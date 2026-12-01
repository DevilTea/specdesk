import type { Assertion, Config, SnapshotPredicate } from './config'
import type { ValidDefinition } from './model-definition'
import Ajv from 'ajv'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import schema from '../schema.json'
import { assertValidDefinition, createRuntime, define, getInitialState, transition, verifyAssertions } from './index'
import { compileConfig } from './model-compiler'

const bit = {
	kind: 'fsm',
	id: 'bit',
	initial: 'off',
	states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } }, unused: {} },
	emits: { pulse: { event: 'flip' } },
} as const satisfies Config
function valid(config: Config): ValidDefinition {
	const d = define(config)
	assertValidDefinition(d)
	return d
}
const state = (is: string, member?: string): SnapshotPredicate => member === undefined ? { kind: 'state', is } : { kind: 'state', member, is }
function invariant(assertion: SnapshotPredicate): Assertion {
	return { kind: 'invariant', assert: assertion }
}
function one(config: Config, assertion: Assertion) {
	return verifyAssertions(valid({ ...config, assertions: { test: assertion } })).results[0]!
}
describe('declarative assertions', () => {
	it('checks the initial snapshot and returns shortest reachability and violation witnesses', () => {
		const d = valid({ ...bit, assertions: {
			initial: invariant(state('on')),
			onlyOff: invariant(state('off')),
			on: { kind: 'reachability', assert: state('on') },
			unreachable: { kind: 'reachability', assert: state('unused') },
			emptyPath: { kind: 'reachability', assert: state('off') },
		} })
		const report = verifyAssertions(d)
		expect(report.status)
			.toBe('fail')
		expect(report.results)
			.toEqual([
				{ path: ['assertions', 'emptyPath'], kind: 'reachability', status: 'pass', witness: { events: [], snapshot: { bit: 'off' } } },
				{ path: ['assertions', 'initial'], kind: 'invariant', status: 'fail', witness: { events: [], snapshot: { bit: 'off' } } },
				{ path: ['assertions', 'on'], kind: 'reachability', status: 'pass', witness: { events: ['flip'], snapshot: { bit: 'on' } } },
				{ path: ['assertions', 'onlyOff'], kind: 'invariant', status: 'fail', witness: { events: ['flip'], snapshot: { bit: 'on' } } },
				{ path: ['assertions', 'unreachable'], kind: 'reachability', status: 'fail' },
			])
		expect(Object.isFrozen(report))
			.toBe(true)
		expect(Object.isFrozen(report.results))
			.toBe(true)
		expect(Object.isFrozen(report.results[0]!.path))
			.toBe(true)
		expect(Object.isFrozen(report.statistics))
			.toBe(true)
		const runtime = createRuntime(d)
		runtime.send('flip')
		expect(runtime.currentState)
			.toEqual({ bit: 'on' })
		runtime.destroy()
	})

	it('checks target predicates with source preconditions and reports vacuity', () => {
		const result = one(bit, { kind: 'transition', event: 'flip', when: state('on'), assert: state('on') })
		expect(result)
			.toEqual({ path: ['assertions', 'test'], kind: 'transition', status: 'fail', witness: { events: ['flip', 'flip'], transition: { source: { bit: 'on' }, event: 'flip', target: { bit: 'off' } }, signals: ['pulse'] } })
		expect(one(bit, { kind: 'transition', event: 'flip', when: state('unused'), assert: state('on') }))
			.toMatchObject({ status: 'pass', applicability: 'none' })
		expect(one(bit, { kind: 'invariant', when: state('unused'), assert: state('on') }))
			.toMatchObject({ status: 'pass', applicability: 'none' })
		expect(one(bit, { kind: 'transition', event: 'flip', when: state('off'), assert: state('on') }))
			.toMatchObject({ status: 'pass', applicability: 'matched' })
		expect(one(bit, { kind: 'invariant', when: state('on'), assert: state('on') }))
			.toMatchObject({ status: 'pass', applicability: 'matched' })
	})

	it('distinguishes enabled, final, and non-final dead ends', () => {
		const flow = { kind: 'fsm', id: 'flow', initial: 'idle', states: {
			idle: { on: { finish: 'done', fail: 'stuck' } },
			done: { type: 'final' },
			stuck: {},
		} } as const satisfies Config
		expect(one(flow, { kind: 'reachability', assert: { kind: 'final' } }))
			.toMatchObject({ status: 'pass', witness: { events: ['finish'], snapshot: { flow: 'done' } } })
		expect(one(flow, invariant({ kind: 'not', of: { kind: 'deadEnd' } })))
			.toMatchObject({ status: 'fail', witness: { events: ['fail'], snapshot: { flow: 'stuck' } } })
		expect(one(flow, invariant({ kind: 'implies', if: { kind: 'final' }, then: { kind: 'not', of: { kind: 'deadEnd' } } })))
			.toMatchObject({ status: 'pass' })
		expect(one(flow, invariant({ kind: 'implies', if: { kind: 'enabled', event: 'finish' }, then: state('idle') })))
			.toMatchObject({ status: 'pass' })
		expect(one(flow, { kind: 'transition', event: 'finish', assert: { kind: 'enabled', event: 'finish' } }))
			.toMatchObject({ status: 'fail' })
	})

	it('uses direct member event availability and root gate separately', () => {
		const done = { kind: 'fsm', id: 'done', initial: 'done', states: { done: { type: 'final' } } } as const
		const config = { kind: 'composition', id: 'root', defs: { bit, done }, members: { bit: 'bit', done: 'done' }, events: { toggle: [{ member: 'bit', event: 'flip' }] }, finalMembers: ['done'] } as const satisfies Config
		expect(one(config, invariant({ kind: 'all', of: [
			{ kind: 'final' },
			{ kind: 'final', member: 'done' },
			{ kind: 'not', of: { kind: 'enabled', event: 'toggle' } },
			{ kind: 'enabled', member: 'bit', event: 'flip' },
			{ kind: 'not', of: { kind: 'deadEnd' } },
		] })))
			.toMatchObject({ status: 'pass' })
		expect(one(config, { kind: 'transition', event: 'toggle', assert: { kind: 'unchanged' } }))
			.toMatchObject({ status: 'pass', applicability: 'none' })
		expect(one(config, { kind: 'reachability', assert: state('on', 'bit') }))
			.toMatchObject({ status: 'fail' })
	})

	it('counts repeated forwarded signals and compares net unchanged state, not internal activity', () => {
		const runner = { kind: 'fsm', id: 'runner', initial: 'a', states: {
			a: { on: { start: 'b' } },
			b: { on: { settle: 'a' } },
		}, emits: { started: { event: 'start' }, pulse: { source: 'a', event: 'start' }, settled: { event: 'settle' } } } as const
		const config = { kind: 'composition', id: 'root', defs: {
			runner,
			// An inner macrostep returns to its initial state.
			inner: { kind: 'composition', id: 'inner', members: { r: 'runner' }, events: { run: [{ member: 'r', event: 'start' }] }, routes: [{ from: { member: 'r', signal: 'started' }, to: [{ member: 'r', event: 'settle' }] }], emits: { pulse: { member: 'r', signal: 'pulse' } } },
		}, members: { inner: 'inner', runner: 'runner' }, events: { run: [{ member: 'inner', event: 'run' }], other: [{ member: 'runner', event: 'start' }] }, emits: { pulse: { member: 'inner', signal: 'pulse' }, other: { member: 'runner', signal: 'pulse' } } } as const satisfies Config
		expect(one(config, { kind: 'transition', event: 'run', assert: { kind: 'all', of: [
			{ kind: 'signal', signal: 'pulse', count: 1 },
			{ kind: 'signal', signal: 'pulse' },
			{ kind: 'signal', signal: 'other', count: 0 },
			{ kind: 'unchanged', member: 'inner' },
			{ kind: 'unchanged', member: 'runner' },
			{ kind: 'unchanged' },
		] } }))
			.toMatchObject({ status: 'pass' })
		expect(one(config, { kind: 'transition', event: 'run', assert: { kind: 'signal', signal: 'pulse', count: 2 } }))
			.toMatchObject({ status: 'fail', witness: { events: ['run'], signals: ['pulse'] } })
		expect(one(config, { kind: 'transition', assert: { kind: 'unchanged' } }))
			.toMatchObject({ status: 'fail', witness: { events: ['other'] } })
		const chain = { kind: 'fsm', id: 'chain', initial: 'a', states: {
			a: { on: { next: 'b' } },
			b: { on: { next: 'done' } },
			done: { type: 'final' },
		}, emits: { pulse: { event: 'next' } } } as const
		const repeated = { kind: 'composition', id: 'repeat', defs: { chain }, members: { chain: 'chain' }, events: { run: [{ member: 'chain', event: 'next' }] }, routes: [{ from: { member: 'chain', signal: 'pulse' }, to: [{ member: 'chain', event: 'next', optional: true }] }], emits: { pulse: { member: 'chain', signal: 'pulse' } } } as const satisfies Config
		expect(one(repeated, { kind: 'transition', event: 'run', assert: { kind: 'signal', signal: 'pulse', count: 2 } }))
			.toMatchObject({ status: 'pass' })
		expect(one(repeated, { kind: 'transition', event: 'run', assert: { kind: 'signal', signal: 'pulse', count: 1 } }))
			.toMatchObject({ status: 'fail', witness: { signals: ['pulse', 'pulse'] } })
	})

	it('verifies declarations once at their lexical scope, including unused definitions', () => {
		const outer = { ...bit, assertions: { flip: { kind: 'reachability', assert: state('on') } } } as const
		const shared = { kind: 'composition', id: 'shared', members: { local: 'leaf' }, events: { toggle: [{ member: 'local', event: 'flip' }] }, assertions: { reaches: { kind: 'reachability', assert: state('on', 'local') } } } as const
		const config = { kind: 'composition', id: 'root', defs: {
			leaf: outer,
			shared,
			unused: { ...bit, assertions: { broken: invariant(state('on')) } },
			wrapper: { kind: 'composition', id: 'wrapper', defs: { leaf: { kind: 'fsm', id: 'shadow', initial: 'idle', states: { idle: {} } } }, members: { a: 'shared', b: 'shared', shadow: 'leaf' } },
		}, members: { one: 'wrapper', two: 'wrapper' }, assertions: {} } as const satisfies Config
		const report = verifyAssertions(valid(config))
		expect(report.results)
			.toEqual([
				{ path: ['defs', 'leaf', 'assertions', 'flip'], kind: 'reachability', status: 'pass', witness: { events: ['flip'], snapshot: { bit: 'on' } } },
				{ path: ['defs', 'shared', 'assertions', 'reaches'], kind: 'reachability', status: 'pass', witness: { events: ['toggle'], snapshot: { local: 'on' } } },
				{ path: ['defs', 'unused', 'assertions', 'broken'], kind: 'invariant', status: 'fail', witness: { events: [], snapshot: { bit: 'off' } } },
			])
	})

	it('keeps exact analysis local for large factored products, including event dependencies', () => {
		const members = Array.from({ length: 16 }, (_, i) => String(i))
		const config = { kind: 'composition', id: 'wide', defs: { bit }, members: Object.fromEntries(members.map(m => [m, 'bit'])), events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'flip' }]])) } as const satisfies Config
		const d = valid({ ...config, assertions: {
			local: invariant({ kind: 'any', of: [state('off', '0'), state('on', '0')] }),
			isolation: { kind: 'transition', event: '1', when: state('on', '0'), assert: { kind: 'unchanged', member: '0' } },
			cross: invariant({ kind: 'not', of: { kind: 'all', of: [state('on', '0'), state('on', '1')] } }),
			available: { kind: 'reachability', assert: { kind: 'enabled', event: '15' } },
		} })
		const report = verifyAssertions(d, { analysis: { maxSnapshots: 20, maxTransitions: 50 } })
		expect(report.results.map(r => r.status))
			.toEqual(['pass', 'fail', 'pass', 'pass'])
		expect(report.results[1])
			.toMatchObject({ witness: { events: ['0', '1'] } })
		expect(report.statistics.exploredSnapshots)
			.toBe(11)
	})

	it('keeps a coupled routing group even when only its destination is observed', () => {
		const config = { kind: 'composition', id: 'root', defs: { bit }, members: { a: 'bit', b: 'bit', c: 'bit' }, events: { flip: [{ member: 'a', event: 'flip' }], other: [{ member: 'c', event: 'flip' }] }, routes: [{ from: { member: 'a', signal: 'pulse' }, to: [{ member: 'b', event: 'flip' }] }] } as const satisfies Config
		expect(one(config, invariant(state('off', 'b'))))
			.toMatchObject({ status: 'fail', witness: { events: ['flip'], snapshot: { a: 'on', b: 'on', c: 'off' } } })
		expect(one(config, invariant({ kind: 'implies', if: state('on', 'b'), then: state('on', 'a') })))
			.toMatchObject({ status: 'pass' })
	})

	it('uses bounded shared analysis work and never promotes incomplete to pass', () => {
		const d = valid({ ...bit, assertions: { a: invariant({ kind: 'any', of: [state('off'), state('on')] }), b: { kind: 'reachability', assert: state('on') } } })
		const full = verifyAssertions(d)
		expect(full.status)
			.toBe('pass')
		const exact = { maxWork: full.statistics.work, maxSnapshots: full.statistics.exploredSnapshots, maxTransitions: full.statistics.exploredTransitions }
		expect(verifyAssertions(d, { analysis: exact }))
			.toEqual(full)
		for (const [key, value] of Object.entries(exact)) {
			const bounded = verifyAssertions(d, { analysis: { ...exact, [key]: value - 1 } })
			expect(bounded.status)
				.toBe('incomplete')
			expect(bounded.results[0])
				.toMatchObject({ status: 'pass' })
			expect(bounded.results[1])
				.toMatchObject({ status: 'incomplete' })
		}
		expect(verifyAssertions(d, { analysis: { maxWork: 0 } }).results.map(r => r.status))
			.toEqual(['incomplete', 'incomplete'])
		expect(verifyAssertions(valid({ ...bit, assertions: { a: invariant(state('on')), z: invariant(state('off')) } }), { analysis: { maxSnapshots: 1 } }))
			.toMatchObject({ status: 'fail', results: [{ status: 'fail' }, { status: 'incomplete', reason: 'snapshots' }] })
		for (const limit of [-1, NaN, Infinity, 0.5]) {
			expect(() => verifyAssertions(d, { analysis: { maxWork: limit } }))
				.toThrow(RangeError)
		}
		expect(() => verifyAssertions({ ...d }))
			.toThrow()
		expect(verifyAssertions(valid(bit)))
			.toEqual({ status: 'pass', results: [], statistics: { work: 0, exploredSnapshots: 0, exploredTransitions: 0 } })
	})

	it('rejects references even in short-circuited predicates and does not pierce a composition', () => {
		const bad = define({ ...bit, assertions: { bad: invariant({ kind: 'any', of: [state('off'), state('missing')] }) } })
		expect(bad.valid)
			.toBe(false)
		expect(bad.diagnostics)
			.toEqual([expect.objectContaining({ code: 'INVALID_ASSERTION', path: ['assertions', 'bad', 'assert', 'of', '1', 'is'] })])
		const composition = { kind: 'composition', id: 'root', defs: { bit, nested: { kind: 'composition', id: 'nested', members: { bit: 'bit' } } }, members: { nested: 'nested' } } as const satisfies Config
		for (const assertion of [
			invariant(state('off', 'nested')),
			invariant(state('off', 'nested.bit')),
			invariant({ kind: 'final', member: 'nested' }),
			invariant({ kind: 'enabled', member: 'nested', event: 'flip' }),
			{ kind: 'transition', event: 'missing', assert: { kind: 'unchanged' } },
			{ kind: 'transition', assert: { kind: 'signal', signal: 'missing' } },
		]) {
			expect(define({ ...composition, assertions: { bad: assertion } }).diagnostics.some(d => d.code === 'INVALID_ASSERTION'))
				.toBe(true)
		}
		expect(define({ ...bit, assertions: { bad: invariant(state('off', 'bit')) } }).valid)
			.toBe(false)
	})

	it('preserves literal reserved and empty keys and frozen assertions', () => {
		const config = { kind: 'composition', id: 'root', defs: { bit }, members: Object.fromEntries([['__proto__', 'bit'], ['', 'bit']]), events: Object.fromEntries([['', [{ member: '__proto__', event: 'flip' }]], ['constructor', [{ member: '', event: 'flip' }]]]), assertions: Object.fromEntries([['__proto__', { kind: 'reachability', assert: state('on', '__proto__') }], ['', { kind: 'reachability', assert: state('on', '') }]]) } as const satisfies Config
		const d = valid(config)
		expect(Object.isFrozen(d.data.assertions))
			.toBe(true)
		expect(verifyAssertions(d).results)
			.toEqual([
				{ path: ['assertions', ''], kind: 'reachability', status: 'pass', witness: { events: ['constructor'], snapshot: Object.fromEntries([['__proto__', 'off'], ['', 'on']]) } },
				{ path: ['assertions', '__proto__'], kind: 'reachability', status: 'pass', witness: { events: [''], snapshot: Object.fromEntries([['__proto__', 'on'], ['', 'off']]) } },
			])
	})

	it('splits all-event assertions by independent event groups and preserves the shortest global witness', () => {
		const members = Array.from({ length: 16 }, (_, i) => String(i))
		const eventNames = ['z', 'a', ...members.slice(2)
			.map(i => `e${i}`)]
		const config = {
			kind: 'composition',
			id: 'wide',
			defs: { bit },
			members: Object.fromEntries(members.map(m => [m, 'bit'])),
			events: Object.fromEntries(members.map((m, i) => [eventNames[i]!, [{ member: m, event: 'flip' }]])),
		} as const satisfies Config
		const isolation = valid({ ...config, assertions: {
			local: { kind: 'transition', when: state('on', '0'), assert: { kind: 'any', of: [{ kind: 'unchanged', member: '0' }, state('off', '0')] } },
		} })
		expect(verifyAssertions(isolation, { analysis: { maxSnapshots: 100, maxTransitions: 200 } }))
			.toMatchObject({
				status: 'pass',
				results: [{ status: 'pass', applicability: 'matched' }],
				statistics: { exploredSnapshots: 62, exploredTransitions: 122 },
			})
		const failure = valid({ ...config, assertions: {
			global: { kind: 'transition', assert: { kind: 'unchanged' } },
		} })
		expect(verifyAssertions(failure, { analysis: { maxSnapshots: 100 } }))
			.toMatchObject({
				status: 'fail',
				results: [{ status: 'fail', witness: { events: ['a'] } }],
			})
		const delayed = valid({ ...config, assertions: {
			global: { kind: 'transition', when: state('on', '0'), assert: state('off', '0') },
		} })
		expect(verifyAssertions(delayed, { analysis: { maxSnapshots: 100, maxTransitions: 200 } }))
			.toMatchObject({
				status: 'fail',
				results: [{ status: 'fail', witness: { events: ['z', 'a'] } }],
			})
		// A later case may contain a shorter witness; cannot certify the
		// first failure as globally shortest after exhausting the ledger.
		expect(verifyAssertions(failure, { analysis: { maxSnapshots: 1 } }))
			.toMatchObject({ status: 'incomplete', results: [{ status: 'incomplete', reason: 'snapshots' }] })
	})

	it('retains all relevant groups for root event availability and global dead-end observations', () => {
		const task = { kind: 'fsm', id: 'task', initial: 'idle', states: { idle: { on: { stop: 'stuck' } }, stuck: {} } } as const
		const config = { kind: 'composition', id: 'root', defs: { task, bit }, members: { a: 'task', b: 'task', c: 'bit' }, events: { a: [{ member: 'a', event: 'stop' }], b: [{ member: 'b', event: 'stop' }] } } as const satisfies Config
		expect(one(config, invariant({ kind: 'not', of: { kind: 'deadEnd' } })))
			.toMatchObject({
				status: 'fail',
				witness: { events: ['a', 'b'], snapshot: { a: 'stuck', b: 'stuck', c: 'off' } },
			})
		expect(one(config, { kind: 'reachability', assert: { kind: 'deadEnd', member: 'a' } }))
			.toMatchObject({ status: 'pass', witness: { events: ['a'] } })
		expect(one(config, invariant({ kind: 'implies', if: state('stuck', 'a'), then: { kind: 'not', of: { kind: 'enabled', event: 'a' } } })))
			.toMatchObject({ status: 'pass' })
		expect(one(config, { kind: 'reachability', assert: { kind: 'all', of: [state('stuck', 'a'), { kind: 'not', of: { kind: 'enabled', event: 'b' } }] } }))
			.toMatchObject({ status: 'pass', witness: { events: ['a', 'b'] } })
	})

	it('matches a separate bit-mask reachability and shortest edge oracle', () => {
		fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 15 }), { minLength: 1, maxLength: 6 }), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), (masks, a, b) => {
			const members = ['a', 'b', 'c', 'd']
			const events = Object.fromEntries(masks.map((mask, i) => [String(i), members.flatMap((member, j) => mask & (1 << j) ? [{ member, event: 'flip' }] : [])]))
			const config = { kind: 'composition', id: 'root', defs: { bit }, members: Object.fromEntries(members.map(m => [m, 'bit'])), events, assertions: {
				invariant: invariant({ kind: 'implies', if: state('on', members[a]), then: state('on', members[b]) }),
				reach: { kind: 'reachability', assert: { kind: 'all', of: [state('on', members[a]), state('on', members[b])] } },
				edge: { kind: 'transition', event: '0', when: state('on', members[a]), assert: state('on', members[b]) },
			} } as const satisfies Config
			const states = new Map<number, string[]>([[0, []]])
			for (const [value, witness] of states) {
				for (let i = 0; i < masks.length; i++) {
					const next = value ^ masks[i]!
					if (!states.has(next))
						states.set(next, [...witness, String(i)])
				}
			}
			const failure = [...states].find(([s]) => Boolean(s & (1 << a)) && !(s & (1 << b)))
			const reach = [...states].find(([s]) => Boolean(s & (1 << a)) && Boolean(s & (1 << b)))
			const edge = [...states].find(([s]) => Boolean(s & (1 << a)) && !((s ^ masks[0]!) & (1 << b)))
			const d = valid(config)
			const report = verifyAssertions(d)
			expect(report.results.map(r => r.status))
				.toEqual([edge ? 'fail' : 'pass', failure ? 'fail' : 'pass', reach ? 'pass' : 'fail'])
			expect(report.results[0])
				.toMatchObject(edge ? { witness: { events: [...edge[1], '0'] } } : { applicability: [...states.keys()].some(s => s & (1 << a)) ? 'matched' : 'none' })
			if (failure) {
				expect(report.results[1])
					.toMatchObject({ witness: { events: failure[1] } })
			}
			if (reach) {
				expect(report.results[2])
					.toMatchObject({ witness: { events: reach[1] } })
			}
			for (const result of report.results) {
				if (result.status === 'incomplete' || !result.witness)
					continue
				let s = getInitialState(d)
				for (const e of result.witness.events)
					s = transition(d, s, e)!.transition.target
				expect(s)
					.toEqual('snapshot' in result.witness ? result.witness.snapshot : result.witness.transition.target)
			}
		}), { seed: 20261204, numRuns: 200 })
	})
})

describe('assertion schema parity', () => {
	const validate = new Ajv({ ownProperties: true })
		.compile(schema)
	function parity(value: unknown, accepted?: boolean) {
		const input = { ...bit, assertions: value }
		const result = compileConfig(input)
		const structural = result.compiled || result.phase === 'references'
		expect(structural)
			.toBe(validate(input))
		if (accepted !== undefined) {
			expect(structural)
				.toBe(accepted)
		}
	}
	it.each([
		[{}, true],
		[null, false],
		[[], false],
		[{ a: { kind: 'invariant', assert: { kind: 'state', is: 'off' } } }, true],
		[{ a: { kind: 'invariant', assert: { kind: 'signal', signal: 'pulse' } } }, false],
		[{ a: { kind: 'reachability', when: { kind: 'state', is: 'off' }, assert: { kind: 'state', is: 'on' } } }, false],
		[{ a: { kind: 'transition', event: 1, assert: { kind: 'unchanged' } } }, false],
		[{ a: { kind: 'transition', when: { kind: 'unchanged' }, assert: { kind: 'unchanged' } } }, false],
		[{ a: { kind: 'transition', assert: { kind: 'signal', signal: 'pulse', count: 0 } } }, true],
		[{ a: { kind: 'transition', assert: { kind: 'signal', signal: 'pulse', count: -1 } } }, false],
		[{ a: { kind: 'transition', assert: { kind: 'signal', signal: 'pulse', count: 0.5 } } }, false],
		[{ a: { kind: 'transition', assert: { kind: 'signal', signal: 'pulse', count: Number.MAX_SAFE_INTEGER + 1 } } }, false],
		[{ a: { kind: 'transition', assert: { kind: 'signal', signal: 'pulse', member: 'bit' } } }, false],
		[{ a: { kind: 'invariant', assert: { kind: 'all', of: [] } } }, false],
		[{ a: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'state', is: 'off' } }, typo: true } }, false],
		[{ a: { kind: 'invariant', assert: { kind: 'implies', if: { kind: 'state', is: 'off' }, then: { kind: 'state', is: 'on' } } } }, true],
	] as const)('matches strict structure %#', parity)
	it('matches generated malformed JSON and nested predicate shapes', () => {
		const atom = fc.oneof(fc.jsonValue(), fc.record({ kind: fc.constantFrom('state', 'enabled', 'signal', 'final', 'unchanged', 'deadEnd'), member: fc.string(), is: fc.string(), event: fc.string(), signal: fc.string(), count: fc.integer() }, { requiredKeys: ['kind'] }))
		const p = fc.oneof(atom, fc.record({ kind: fc.constantFrom('all', 'any'), of: fc.array(atom, { maxLength: 4 }) }), fc.record({ kind: fc.constant('implies'), if: atom, then: atom }), fc.record({ kind: fc.constant('not'), of: atom }))
		const a = fc.record({ kind: fc.constantFrom('invariant', 'transition', 'reachability'), event: fc.string(), when: p, assert: p }, { requiredKeys: ['kind', 'assert'] })
		fc.assert(fc.property(fc.oneof(fc.jsonValue(), fc.dictionary(fc.string({ maxLength: 6 }), a, { maxKeys: 3 })), value => parity(value)), { seed: 20261205, numRuns: 500 })
	})
})
