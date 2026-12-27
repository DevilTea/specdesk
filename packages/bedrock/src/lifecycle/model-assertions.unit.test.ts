import type { LifecycleAssertion, LifecycleConfig, SnapshotPredicate } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import Ajv from 'ajv'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import schema from '../../schemas/lifecycle.json'
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle, getInitialState, transition, verifyLifecycleAssertions } from './index'
import { compileConfig } from './model-compiler'

const bit = {
	kind: 'fsm',
	id: 'bit',
	initial: 'off',
	states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } }, unused: {} },
	emits: { pulse: { event: 'flip' } },
} as const satisfies LifecycleConfig
function valid(config: LifecycleConfig): ValidLifecycleDefinition {
	const d = defineLifecycle(config)
	assertValidLifecycle(d)
	return d
}
const state = (is: string, member?: string): SnapshotPredicate => member === undefined ? { kind: 'state', is } : { kind: 'state', member, is }
function invariant(assertion: SnapshotPredicate): LifecycleAssertion {
	return { kind: 'invariant', assert: assertion }
}
function one(config: LifecycleConfig, assertion: LifecycleAssertion) {
	return verifyLifecycleAssertions(valid({ ...config, assertions: { test: assertion } })).results[0]!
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
		const report = verifyLifecycleAssertions(d)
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
		const runtime = createLifecycleRuntime(d)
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
		} } as const satisfies LifecycleConfig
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
		const config = { kind: 'composition', id: 'root', defs: { bit, done }, members: { bit: 'bit', done: 'done' }, events: { toggle: [{ member: 'bit', event: 'flip' }] }, finalMembers: ['done'] } as const satisfies LifecycleConfig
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
			// 內層的 macrostep 回到它的初始狀態。
			inner: { kind: 'composition', id: 'inner', members: { r: 'runner' }, events: { run: [{ member: 'r', event: 'start' }] }, routes: [{ from: { member: 'r', signal: 'started' }, to: [{ member: 'r', event: 'settle' }] }], emits: { pulse: { member: 'r', signal: 'pulse' } } },
		}, members: { inner: 'inner', runner: 'runner' }, events: { run: [{ member: 'inner', event: 'run' }], other: [{ member: 'runner', event: 'start' }] }, emits: { pulse: { member: 'inner', signal: 'pulse' }, other: { member: 'runner', signal: 'pulse' } } } as const satisfies LifecycleConfig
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
		const repeated = { kind: 'composition', id: 'repeat', defs: { chain }, members: { chain: 'chain' }, events: { run: [{ member: 'chain', event: 'next' }] }, routes: [{ from: { member: 'chain', signal: 'pulse' }, to: [{ member: 'chain', event: 'next', optional: true }] }], emits: { pulse: { member: 'chain', signal: 'pulse' } } } as const satisfies LifecycleConfig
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
		}, members: { one: 'wrapper', two: 'wrapper' }, assertions: {} } as const satisfies LifecycleConfig
		const report = verifyLifecycleAssertions(valid(config))
		expect(report.results)
			.toEqual([
				{ path: ['defs', 'leaf', 'assertions', 'flip'], kind: 'reachability', status: 'pass', witness: { events: ['flip'], snapshot: { bit: 'on' } } },
				{ path: ['defs', 'shared', 'assertions', 'reaches'], kind: 'reachability', status: 'pass', witness: { events: ['toggle'], snapshot: { local: 'on' } } },
				{ path: ['defs', 'unused', 'assertions', 'broken'], kind: 'invariant', status: 'fail', witness: { events: [], snapshot: { bit: 'off' } } },
			])
	})

	it('keeps exact analysis local for large factored products, including event dependencies', () => {
		const members = Array.from({ length: 16 }, (_, i) => String(i))
		const config = { kind: 'composition', id: 'wide', defs: { bit }, members: Object.fromEntries(members.map(m => [m, 'bit'])), events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'flip' }]])) } as const satisfies LifecycleConfig
		const d = valid({ ...config, assertions: {
			local: invariant({ kind: 'any', of: [state('off', '0'), state('on', '0')] }),
			isolation: { kind: 'transition', event: '1', when: state('on', '0'), assert: { kind: 'unchanged', member: '0' } },
			cross: invariant({ kind: 'not', of: { kind: 'all', of: [state('on', '0'), state('on', '1')] } }),
			available: { kind: 'reachability', assert: { kind: 'enabled', event: '15' } },
		} })
		const report = verifyLifecycleAssertions(d, { analysis: { maxSnapshots: 20, maxTransitions: 50 } })
		expect(report.results.map(r => r.status))
			.toEqual(['pass', 'fail', 'pass', 'pass'])
		expect(report.results[1])
			.toMatchObject({ witness: { events: ['0', '1'] } })
		expect(report.statistics.exploredSnapshots)
			.toBe(11)
	})

	it('keeps a coupled routing group even when only its destination is observed', () => {
		const config = { kind: 'composition', id: 'root', defs: { bit }, members: { a: 'bit', b: 'bit', c: 'bit' }, events: { flip: [{ member: 'a', event: 'flip' }], other: [{ member: 'c', event: 'flip' }] }, routes: [{ from: { member: 'a', signal: 'pulse' }, to: [{ member: 'b', event: 'flip' }] }] } as const satisfies LifecycleConfig
		expect(one(config, invariant(state('off', 'b'))))
			.toMatchObject({ status: 'fail', witness: { events: ['flip'], snapshot: { a: 'on', b: 'on', c: 'off' } } })
		expect(one(config, invariant({ kind: 'implies', if: state('on', 'b'), then: state('on', 'a') })))
			.toMatchObject({ status: 'pass' })
	})

	it('uses bounded shared analysis work and never promotes incomplete to pass', () => {
		const d = valid({ ...bit, assertions: { a: invariant({ kind: 'any', of: [state('off'), state('on')] }), b: { kind: 'reachability', assert: state('on') } } })
		const full = verifyLifecycleAssertions(d)
		expect(full.status)
			.toBe('pass')
		const exact = { maxWork: full.statistics.work, maxSnapshots: full.statistics.exploredSnapshots, maxTransitions: full.statistics.exploredTransitions }
		expect(verifyLifecycleAssertions(d, { analysis: exact }))
			.toEqual(full)
		for (const [key, value] of Object.entries(exact)) {
			const bounded = verifyLifecycleAssertions(d, { analysis: { ...exact, [key]: value - 1 } })
			expect(bounded.status)
				.toBe('incomplete')
			expect(bounded.results[0])
				.toMatchObject({ status: 'pass' })
			expect(bounded.results[1])
				.toMatchObject({ status: 'incomplete' })
		}
		expect(verifyLifecycleAssertions(d, { analysis: { maxWork: 0 } }).results.map(r => r.status))
			.toEqual(['incomplete', 'incomplete'])
		expect(verifyLifecycleAssertions(valid({ ...bit, assertions: { a: invariant(state('on')), z: invariant(state('off')) } }), { analysis: { maxSnapshots: 1 } }))
			.toMatchObject({ status: 'fail', results: [{ status: 'fail' }, { status: 'incomplete', reason: 'snapshots' }] })
		for (const limit of [-1, NaN, Infinity, 0.5]) {
			expect(() => verifyLifecycleAssertions(d, { analysis: { maxWork: limit } }))
				.toThrow(RangeError)
		}
		expect(() => verifyLifecycleAssertions({ ...d }))
			.toThrow()
		expect(verifyLifecycleAssertions(valid(bit)))
			.toEqual({ status: 'pass', results: [], statistics: { work: 0, exploredSnapshots: 0, exploredTransitions: 0 } })
	})

	it('rejects references even in short-circuited predicates and does not pierce a composition', () => {
		const bad = defineLifecycle({ ...bit, assertions: { bad: invariant({ kind: 'any', of: [state('off'), state('missing')] }) } })
		expect(bad.valid)
			.toBe(false)
		expect(bad.diagnostics)
			.toEqual([expect.objectContaining({ code: 'INVALID_ASSERTION', path: ['assertions', 'bad', 'assert', 'of', '1', 'is'] })])
		const composition = { kind: 'composition', id: 'root', defs: { bit, nested: { kind: 'composition', id: 'nested', members: { bit: 'bit' } } }, members: { nested: 'nested' } } as const satisfies LifecycleConfig
		for (const assertion of [
			invariant(state('off', 'nested')),
			invariant(state('off', 'nested.bit')),
			invariant({ kind: 'final', member: 'nested' }),
			invariant({ kind: 'enabled', member: 'nested', event: 'flip' }),
			{ kind: 'transition', event: 'missing', assert: { kind: 'unchanged' } },
			{ kind: 'transition', assert: { kind: 'signal', signal: 'missing' } },
		]) {
			expect(defineLifecycle({ ...composition, assertions: { bad: assertion } }).diagnostics.some(d => d.code === 'INVALID_ASSERTION'))
				.toBe(true)
		}
		expect(defineLifecycle({ ...bit, assertions: { bad: invariant(state('off', 'bit')) } }).valid)
			.toBe(false)
	})

	it('preserves literal reserved and empty keys and frozen assertions', () => {
		const config = { kind: 'composition', id: 'root', defs: { bit }, members: Object.fromEntries([['__proto__', 'bit'], ['', 'bit']]), events: Object.fromEntries([['', [{ member: '__proto__', event: 'flip' }]], ['constructor', [{ member: '', event: 'flip' }]]]), assertions: Object.fromEntries([['__proto__', { kind: 'reachability', assert: state('on', '__proto__') }], ['', { kind: 'reachability', assert: state('on', '') }]]) } as const satisfies LifecycleConfig
		const d = valid(config)
		expect(Object.isFrozen(d.data.assertions))
			.toBe(true)
		expect(verifyLifecycleAssertions(d).results)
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
		} as const satisfies LifecycleConfig
		const isolation = valid({ ...config, assertions: {
			local: { kind: 'transition', when: state('on', '0'), assert: { kind: 'any', of: [{ kind: 'unchanged', member: '0' }, state('off', '0')] } },
		} })
		expect(verifyLifecycleAssertions(isolation, { analysis: { maxSnapshots: 100, maxTransitions: 200 } }))
			.toMatchObject({
				status: 'pass',
				results: [{ status: 'pass', applicability: 'matched' }],
				statistics: { exploredSnapshots: 62, exploredTransitions: 122 },
			})
		const failure = valid({ ...config, assertions: {
			global: { kind: 'transition', assert: { kind: 'unchanged' } },
		} })
		expect(verifyLifecycleAssertions(failure, { analysis: { maxSnapshots: 100 } }))
			.toMatchObject({
				status: 'fail',
				results: [{ status: 'fail', witness: { events: ['a'] } }],
			})
		const delayed = valid({ ...config, assertions: {
			global: { kind: 'transition', when: state('on', '0'), assert: state('off', '0') },
		} })
		expect(verifyLifecycleAssertions(delayed, { analysis: { maxSnapshots: 100, maxTransitions: 200 } }))
			.toMatchObject({
				status: 'fail',
				results: [{ status: 'fail', witness: { events: ['z', 'a'] } }],
			})
		// A later case may contain a shorter witness; cannot certify the
		// first failure as globally shortest after exhausting the ledger.
		expect(verifyLifecycleAssertions(failure, { analysis: { maxSnapshots: 1 } }))
			.toMatchObject({ status: 'incomplete', results: [{ status: 'incomplete', reason: 'snapshots' }] })
	})

	it('retains all relevant groups for root event availability and global dead-end observations', () => {
		const task = { kind: 'fsm', id: 'task', initial: 'idle', states: { idle: { on: { stop: 'stuck' } }, stuck: {} } } as const
		const config = { kind: 'composition', id: 'root', defs: { task, bit }, members: { a: 'task', b: 'task', c: 'bit' }, events: { a: [{ member: 'a', event: 'stop' }], b: [{ member: 'b', event: 'stop' }] } } as const satisfies LifecycleConfig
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

	it('reports exact lexical reference paths in every Boolean branch and source condition', () => {
		const d = defineLifecycle({ ...bit, assertions: {
			z: { kind: 'transition', event: 'missing', when: { kind: 'enabled', event: 'bad' }, assert: { kind: 'signal', signal: 'missing' } },
			a: { kind: 'invariant', when: { kind: 'not', of: state('missing') }, assert: { kind: 'implies', if: { kind: 'final' }, then: state('off', 'missing') } },
		} })
		expect(d.valid)
			.toBe(false)
		expect(d.diagnostics)
			.toMatchObject([
				{ code: 'INVALID_ASSERTION', path: ['assertions', 'a', 'when', 'of', 'is'], message: 'Expected a declared state of a visible FSM.' },
				{ code: 'INVALID_ASSERTION', path: ['assertions', 'a', 'assert', 'if'], message: 'Selected model has no final contract.' },
				{ code: 'INVALID_ASSERTION', path: ['assertions', 'a', 'assert', 'then', 'member'], message: 'Expected a direct member of this composition.' },
				{ code: 'INVALID_ASSERTION', path: ['assertions', 'z', 'event'], message: 'Unknown public event.' },
				{ code: 'INVALID_ASSERTION', path: ['assertions', 'z', 'when', 'event'], message: 'Unknown public event of the selected model.' },
				{ code: 'INVALID_ASSERTION', path: ['assertions', 'z', 'assert', 'signal'], message: 'Unknown public signal.' },
			])
	})

	it('distinguishes absent signals, changing direct members and nested observations', () => {
		const leaf = { kind: 'fsm', id: 'task', initial: 'idle', states: { idle: { on: { run: 'done', stay: 'idle' } }, done: { type: 'final' } }, emits: { done: { event: 'run' } } } as const
		const inner = { kind: 'composition', id: 'inner', members: { task: 'leaf' }, events: { run: [{ member: 'task', event: 'run' }], stay: [{ member: 'task', event: 'stay' }] }, finalMembers: ['task'], emits: { done: { final: true } } } as const
		const config = { kind: 'composition', id: 'root', defs: { leaf, inner }, members: { direct: 'leaf', child: 'inner' }, events: { direct: [{ member: 'direct', event: 'run' }], run: [{ member: 'child', event: 'run' }], stay: [{ member: 'child', event: 'stay' }] }, emits: { done: { member: 'child', signal: 'done' } } } as const satisfies LifecycleConfig
		expect(one(config, { kind: 'transition', event: 'stay', assert: { kind: 'signal', signal: 'done' } }))
			.toMatchObject({ status: 'fail', witness: { events: ['stay'], signals: [] } })
		expect(one(config, { kind: 'transition', event: 'direct', assert: { kind: 'unchanged', member: 'direct' } }))
			.toMatchObject({ status: 'fail', witness: { events: ['direct'] } })
		expect(one(config, { kind: 'transition', event: 'run', assert: { kind: 'unchanged', member: 'child' } }))
			.toMatchObject({ status: 'fail', witness: { events: ['run'] } })
		expect(one(config, { kind: 'reachability', assert: { kind: 'final', member: 'child' } }))
			.toMatchObject({ status: 'pass', witness: { events: ['run'] } })
		expect(one(config, { kind: 'reachability', assert: { kind: 'enabled', member: 'child', event: 'stay' } }))
			.toMatchObject({ status: 'pass', witness: { events: [] } })
		expect(one(config, { kind: 'transition', event: 'run', assert: { kind: 'not', of: { kind: 'enabled', member: 'child', event: 'stay' } } }))
			.toMatchObject({ status: 'pass', applicability: 'matched' })
	})

	it('validates every analysis limit and reports the specific exhausted ledger', () => {
		const d = valid({ ...bit, assertions: { a: invariant({ kind: 'any', of: [state('off'), state('on')] }), b: invariant(state('on')) } })
		for (const key of ['maxWork', 'maxSnapshots', 'maxTransitions'] as const) {
			for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
				expect(() => verifyLifecycleAssertions(d, { analysis: { [key]: value } }))
					.toThrow(`Invalid assertion analysis limit: ${key}`)
			}
		}
		for (const [key, reason] of [['maxWork', 'work'], ['maxSnapshots', 'snapshots'], ['maxTransitions', 'transitions']] as const) {
			const report = verifyLifecycleAssertions(d, { analysis: { [key]: 0 } })
			expect(report.results)
				.toMatchObject([{ status: 'incomplete', reason }, { status: 'incomplete', reason }])
			expect(report.status)
				.toBe('incomplete')
		}
		const full = verifyLifecycleAssertions(d)
		// Work is charged to the enclosing analysis even while the verified
		// macrostep runs. Exhaustion must never escape as a normal failure.
		for (let maxWork = 0; maxWork < full.statistics.work; maxWork++) {
			const report = verifyLifecycleAssertions(d, { analysis: { maxWork } })
			expect(report.status)
				.toBe('incomplete')
			expect(report.statistics.work)
				.toBeLessThanOrEqual(maxWork)
		}
	})

	it('preserves vacuity for a large all-event assertion whose when never matches', () => {
		const members = Array.from({ length: 10 }, (_, i) => String(i))
		const config = { kind: 'composition', id: 'wide', defs: { bit }, members: Object.fromEntries(members.map(m => [m, 'bit'])), events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'flip' }]])) } as const satisfies LifecycleConfig
		expect(one(config, { kind: 'transition', when: state('unused', '0'), assert: { kind: 'unchanged' } }))
			.toMatchObject({ status: 'pass', applicability: 'none' })
		const allMembers = { ...config, assertions: { test: { kind: 'transition', assert: { kind: 'all', of: members.map(member => ({ kind: 'any', of: [state('off', member), state('on', member)] })) } } } } as const satisfies LifecycleConfig
		const bounded = verifyLifecycleAssertions(valid(allMembers), { analysis: { maxSnapshots: 2 } })
		expect(bounded)
			.toMatchObject({ status: 'incomplete', results: [{ status: 'incomplete', reason: 'snapshots' }] })
	})

	it('matches a separate bit-mask reachability and shortest edge oracle', () => {
		fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 15 }), { minLength: 1, maxLength: 6 }), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), (masks, a, b) => {
			const members = ['a', 'b', 'c', 'd']
			const events = Object.fromEntries(masks.map((mask, i) => [String(i), members.flatMap((member, j) => mask & (1 << j) ? [{ member, event: 'flip' }] : [])]))
			const config = { kind: 'composition', id: 'root', defs: { bit }, members: Object.fromEntries(members.map(m => [m, 'bit'])), events, assertions: {
				invariant: invariant({ kind: 'implies', if: state('on', members[a]), then: state('on', members[b]) }),
				reach: { kind: 'reachability', assert: { kind: 'all', of: [state('on', members[a]), state('on', members[b])] } },
				edge: { kind: 'transition', event: '0', when: state('on', members[a]), assert: state('on', members[b]) },
			} } as const satisfies LifecycleConfig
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
			const report = verifyLifecycleAssertions(d)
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

describe('filtered transitions', () => {
	// Two independent bits: without a filter the factorization would check each bit's
	// events alone, so these cases also pin that a filter always explores the full graph.
	const pair = { kind: 'composition', id: 'root', defs: { bit }, members: { a: 'bit', b: 'bit' }, events: { fa: [{ member: 'a', event: 'flip' }], fb: [{ member: 'b', event: 'flip' }] } } as const satisfies LifecycleConfig
	const memberOf = (snapshot: unknown, member: string) => (snapshot as Record<string, string>)[member]
	// b may flip only while a is off.
	const guard = ({ snapshot, event }: { snapshot: unknown, event: string }) => event !== 'fb' || memberOf(snapshot, 'a') === 'off'
	function filtered(config: LifecycleConfig, assertions: Record<string, LifecycleAssertion>, allowTransition = guard) {
		return verifyLifecycleAssertions(valid({ ...config, assertions }), { allowTransition }).results
	}

	it('restricts safety, transition and reachability obligations to the filtered subgraph', () => {
		const assertions = {
			never: invariant({ kind: 'not', of: { kind: 'all', of: [state('on', 'a'), state('on', 'b')] } }),
			stable: { kind: 'transition', event: 'fb', when: state('on', 'a'), assert: { kind: 'unchanged', member: 'b' } },
			both: { kind: 'reachability', assert: { kind: 'all', of: [state('on', 'a'), state('on', 'b')] } },
			bOn: { kind: 'reachability', assert: state('on', 'b') },
		} satisfies Record<string, LifecycleAssertion>
		expect(verifyLifecycleAssertions(valid({ ...pair, assertions })).results.map(r => [r.path[1], r.status]))
			.toEqual([['bOn', 'pass'], ['both', 'pass'], ['never', 'fail'], ['stable', 'fail']])
		expect(filtered(pair, assertions))
			.toEqual([
				{ path: ['assertions', 'bOn'], kind: 'reachability', status: 'pass', witness: { events: ['fb'], snapshot: { a: 'off', b: 'on' } } },
				{ path: ['assertions', 'both'], kind: 'reachability', status: 'pass', witness: { events: ['fb', 'fa'], snapshot: { a: 'on', b: 'on' } } },
				{ path: ['assertions', 'never'], kind: 'invariant', status: 'fail', witness: { events: ['fb', 'fa'], snapshot: { a: 'on', b: 'on' } } },
				{ path: ['assertions', 'stable'], kind: 'transition', status: 'pass', applicability: 'none' },
			])
		const blocked = filtered(pair, assertions, ({ event }) => event !== 'fb')
		expect(blocked.map(r => [r.path[1], r.status]))
			.toEqual([['bOn', 'fail'], ['both', 'fail'], ['never', 'pass'], ['stable', 'pass']])
	})

	it('treats a snapshot whose enabled events are all filtered as having no successor', () => {
		const assertions = {
			recover: { kind: 'recoverability', when: state('on', 'a'), assert: state('off', 'b') },
			respond: { kind: 'response', when: state('on', 'b'), assert: state('off', 'b'), within: 4 },
		} satisfies Record<string, LifecycleAssertion>
		expect(verifyLifecycleAssertions(valid({ ...pair, assertions })).results.map(r => r.status))
			.toEqual(['pass', 'fail'])
		// Only fa is allowed after b turns on: b stays on forever.
		const results = filtered(pair, assertions, ({ snapshot, event }) => event === 'fa' || memberOf(snapshot, 'b') === 'off')
		expect(results[0])
			.toMatchObject({ status: 'fail', witness: { events: ['fa', 'fb'], snapshot: { a: 'on', b: 'on' }, minimumSteps: null } })
		expect(results[1])
			.toMatchObject({ status: 'fail', witness: { events: ['fb'], continuation: ['fa', 'fa', 'fa', 'fa'], reason: 'deadline' } })
		// With every edge filtered, the initial snapshot is a dead end.
		expect(filtered(bit, { back: { kind: 'response', assert: state('on'), within: 3 } }, () => false)[0])
			.toMatchObject({ status: 'fail', witness: { events: [], continuation: [], reason: 'dead-end' } })
	})

	it('passes the declaration path, the source snapshot and the event to the filter', () => {
		const seen: string[] = []
		const shared = { kind: 'composition', id: 'shared', members: { local: 'leaf' }, events: { toggle: [{ member: 'local', event: 'flip' }] }, assertions: { reaches: { kind: 'reachability', assert: state('on', 'local') } } } as const
		const config = { kind: 'composition', id: 'root', defs: { leaf: bit, shared }, members: { one: 'shared' }, events: { go: [{ member: 'one', event: 'toggle' }] }, assertions: { busy: { kind: 'reachability', assert: { kind: 'not', of: { kind: 'enabled', event: 'go' } } } } } as const satisfies LifecycleConfig
		const report = verifyLifecycleAssertions(valid(config), { allowTransition: ({ declaration, snapshot, event }) => {
			seen.push(`${declaration.join('/')}|${JSON.stringify(snapshot)}|${event}`)
			return declaration.length > 0
		} })
		// `enabled` at the root follows the filter too: `go` is filtered everywhere, so it is never enabled.
		expect(report.results.map(r => [r.path.join('/'), r.status]))
			.toEqual([['defs/shared/assertions/reaches', 'pass'], ['assertions/busy', 'pass']])
		expect(seen)
			.toEqual([
				'defs/shared|{"local":"off"}|toggle',
				'|{"one":{"local":"off"}}|go',
			])
	})
})

describe('state predicates under a filter', () => {
	const pair = { kind: 'composition', id: 'root', defs: { bit }, members: { a: 'bit', b: 'bit' }, events: { fa: [{ member: 'a', event: 'flip' }], fb: [{ member: 'b', event: 'flip' }] } } as const satisfies LifecycleConfig
	const memberOf = (snapshot: unknown, member: string) => (snapshot as Record<string, string>)[member]
	// a 是 off 的時候 b 才能切換。
	const guard = ({ snapshot, event }: { snapshot: unknown, event: string }) => event !== 'fb' || memberOf(snapshot, 'a') === 'off'
	const statuses = (config: LifecycleConfig, assertions: Record<string, LifecycleAssertion>, allowTransition?: typeof guard) =>
		verifyLifecycleAssertions(valid({ ...config, assertions }), allowTransition ? { allowTransition } : {}).results.map(r => [r.path.at(-1), r.status])
	const blockedB = { kind: 'not', of: { kind: 'enabled', event: 'fb' } } as const satisfies SnapshotPredicate

	it('does not count a filtered event as enabled at the root', () => {
		// 過濾擋住某個事件、invariant 說那時不能發生這個事件：改之前照模型判斷，照樣不成立。
		const assertions = { blocked: { kind: 'invariant', when: state('on', 'a'), assert: blockedB } } satisfies Record<string, LifecycleAssertion>
		expect(statuses(pair, assertions))
			.toEqual([['blocked', 'fail']])
		expect(statuses(pair, assertions, guard))
			.toEqual([['blocked', 'pass']])
		// 過濾每個快照分開判斷：a 是 off 時 fb 仍然可用。
		expect(statuses(pair, { open: invariant({ kind: 'implies', if: state('off', 'a'), then: { kind: 'enabled', event: 'fb' } }) }, guard))
			.toEqual([['open', 'pass']])
	})

	it('counts a non-final snapshot whose enabled events are all filtered as a dead end', () => {
		const assertions = { stuck: invariant({ kind: 'not', of: { kind: 'deadEnd' } }) } satisfies Record<string, LifecycleAssertion>
		expect(statuses(pair, assertions))
			.toEqual([['stuck', 'pass']])
		// a 變成 on 之後 a 不能切回、b 也不能切換：{ a: on, b: off } 沒有放行的出口。
		const result = verifyLifecycleAssertions(valid({ ...pair, assertions }), { allowTransition: ({ snapshot, event }) => memberOf(snapshot, 'a') === 'off' && event === 'fa' }).results[0]!
		expect(result)
			.toMatchObject({ status: 'fail', witness: { events: ['fa'], snapshot: { a: 'on', b: 'off' } } })
		// 每個出口都放行的過濾不改變結果。
		expect(statuses(pair, assertions, () => true))
			.toEqual([['stuck', 'pass']])
	})

	it('keeps a final snapshot out of dead ends, and makes a non-final one with no allowed exit a dead end', () => {
		const done = { kind: 'fsm', id: 'done', initial: 'open', states: { open: { on: { close: 'closed', poke: 'open' } }, closed: { type: 'final' } } } as const satisfies LifecycleConfig
		const assertions = { stuck: invariant({ kind: 'not', of: { kind: 'deadEnd' } }) } satisfies Record<string, LifecycleAssertion>
		// 只放行 `close`：`closed` 沒有出口，但是 final，所以沒有卡住。
		expect(statuses(done, assertions, ({ event }) => event === 'close'))
			.toEqual([['stuck', 'pass']])
		// 全部擋住：`open` 不是 final，也沒有放行的出口。
		expect(statuses(done, assertions, () => false))
			.toEqual([['stuck', 'fail']])
	})

	it('judges a member-selected predicate on the member itself, and a root observable through the filter', () => {
		// 用 member 選 b 的 `enabled`、`deadEnd`：b 自己的 `flip` 在 b 裡面一直可用，不管根的過濾。
		expect(statuses(pair, { member: invariant({ kind: 'enabled', member: 'b', event: 'flip' }) }, () => false))
			.toEqual([['member', 'pass']])
		expect(statuses(pair, { memberStuck: invariant({ kind: 'not', of: { kind: 'deadEnd', member: 'b' } }) }, () => false))
			.toEqual([['memberStuck', 'pass']])
		// 根的 observable 讀 `enabled` 時和謂詞本身一樣照過濾。
		const observed = { ...pair, observables: { canFlipB: { kind: 'enabled', event: 'fb' } } } as const satisfies LifecycleConfig
		const assertions = { blocked: { kind: 'invariant', when: state('on', 'a'), assert: { kind: 'not', of: { kind: 'observable', name: 'canFlipB' } } } } satisfies Record<string, LifecycleAssertion>
		expect(statuses(observed, assertions))
			.toEqual([['blocked', 'fail']])
		expect(statuses(observed, assertions, guard))
			.toEqual([['blocked', 'pass']])
	})

	it('reads the filtered availability in a transition\'s when and assert', () => {
		// assert：fa 把 a 切成 on 之後 fb 不可用。
		const target = { after: { kind: 'transition', event: 'fa', when: state('off', 'a'), assert: blockedB } } satisfies Record<string, LifecycleAssertion>
		expect(statuses(pair, target))
			.toEqual([['after', 'fail']])
		expect(statuses(pair, target, guard))
			.toEqual([['after', 'pass']])
		// when：只有 fb 被擋住的快照才算，這時的 fa 把 a 切回 off，所以「a 仍然是 on」不成立；照模型判斷時沒有快照符合 when。
		const source = { from: { kind: 'transition', event: 'fa', when: blockedB, assert: state('on', 'a') } } satisfies Record<string, LifecycleAssertion>
		expect(statuses(pair, source, guard))
			.toEqual([['from', 'fail']])
		expect(statuses(pair, source)[0]![1]).not.toBe('fail')
	})

	it('answers response obligations from the same filtered availability, in assert and in when', () => {
		// assert：「a 變成 on 之後，b 終究不能切換」，有過濾時馬上成立。
		const settle = { settle: { kind: 'response', when: state('on', 'a'), assert: blockedB, within: 3 } } satisfies Record<string, LifecycleAssertion>
		expect(statuses(pair, settle))
			.toEqual([['settle', 'fail']])
		expect(statuses(pair, settle, guard))
			.toEqual([['settle', 'pass']])
		// when：fb 被擋住的快照才要求 b 終究變成 on；只能切 a 的後續可以一直不碰 b，所以有過濾時不成立，照模型判斷時沒有快照符合 when。
		const unblock = { unblock: { kind: 'response', when: blockedB, assert: state('on', 'b'), within: 3 } } satisfies Record<string, LifecycleAssertion>
		expect(statuses(pair, unblock))
			.toEqual([['unblock', 'pass']])
		expect(statuses(pair, unblock, guard))
			.toEqual([['unblock', 'fail']])
	})

	it('applies the filter of each analysed declaration to its own predicates, nested ones included', () => {
		// 巢狀宣告 defs/bit 自己的 assertion：過濾擋住 defs/bit 的 `flip` 時，它自己的 `enabled` 也照過濾判斷。
		const nested = { ...pair, defs: { bit: { ...bit, assertions: { frozen: invariant({ kind: 'not', of: { kind: 'enabled', event: 'flip' } }) } } } } as const satisfies LifecycleConfig
		const run = (allowTransition?: (input: { declaration: readonly string[] }) => boolean) =>
			verifyLifecycleAssertions(valid(nested), allowTransition ? { allowTransition } : {}).results.map(r => [r.path.join('/'), r.status])
		expect(run())
			.toEqual([['defs/bit/assertions/frozen', 'fail']])
		expect(run(({ declaration }) => declaration.length === 0))
			.toEqual([['defs/bit/assertions/frozen', 'pass']])
	})
})

describe('uncertain transitions', () => {
	type Graph = Readonly<Record<string, Readonly<Record<string, string>>>>
	const machine = (states: Graph) => ({ kind: 'fsm', id: 'm', initial: 'a', states: Object.fromEntries(Object.entries(states)
		.map(([name, on]) => [name, { on }])) }) as const satisfies LifecycleConfig
	const at = (snapshot: unknown) => (snapshot as Record<string, string>).m!
	/** `uncertain` 是 `<狀態>.<事件>`。 */
	function views(states: Graph, assertion: LifecycleAssertion, uncertain: readonly string[], removed: readonly string[] = []) {
		const definition = valid({ ...machine(states), assertions: { test: assertion } })
		const [pessimistic, optimistic] = (['pessimistic', 'optimistic'] as const).map(view => verifyLifecycleAssertions(definition, {
			...(removed.length > 0 ? { allowTransition: ({ snapshot, event }: { snapshot: unknown, event: string }) => !removed.includes(`${at(snapshot)}.${event}`) } : {}),
			uncertain: { view, transition: ({ snapshot, event }) => uncertain.includes(`${at(snapshot)}.${event}`) },
		}).results[0]!)
		return { pessimistic: pessimistic!, optimistic: optimistic! }
	}
	const status = ({ pessimistic, optimistic }: ReturnType<typeof views>) => [pessimistic.status, optimistic.status]
	const line = { a: { go: 'b' }, b: { back: 'a' } } as const

	it('settles an obligation only when it does not depend on an uncertain edge', () => {
		const reach = { kind: 'reachability', assert: state('b') } as const
		const never = invariant({ kind: 'not', of: state('b') })
		expect(views(line, reach, ['a.go']))
			.toMatchObject({ pessimistic: { status: 'fail' }, optimistic: { status: 'pass', witness: { events: ['go'] } } })
		expect(views(line, never, ['a.go']))
			.toMatchObject({ pessimistic: { status: 'fail', witness: { events: ['go'] } }, optimistic: { status: 'pass' } })
		// 不經過不確定的邊也走得到、也違反。
		const twice = { a: { go: 'b', walk: 'c' }, b: {}, c: { on: 'b' } }
		expect(status(views(twice, reach, ['a.go'])))
			.toEqual(['pass', 'pass'])
		expect(views(twice, never, ['a.go']))
			.toMatchObject({ pessimistic: { status: 'fail', witness: { events: ['go'] } }, optimistic: { status: 'fail', witness: { events: ['walk', 'on'] } } })
		expect(status(views(twice, { kind: 'transition', event: 'go', assert: { kind: 'unchanged' } }, ['a.go'])))
			.toEqual(['fail', 'pass'])
	})

	it('needs a certain way back from every state an uncertain edge may reach', () => {
		const home = { kind: 'recoverability', assert: state('a') } as const
		// 兩條邊都在、都不在時都成立；只有去的那一條在時不成立。
		expect(views(line, home, ['a.go', 'b.back']))
			.toMatchObject({ pessimistic: { status: 'fail', witness: { events: ['go'], minimumSteps: null } }, optimistic: { status: 'pass' } })
		expect(status(views(line, home, ['a.go'])))
			.toEqual(['pass', 'pass'])
		expect(status(views(line, home, ['b.back'])))
			.toEqual(['fail', 'pass'])
		const lost = { a: { go: 'b', slip: 'c' }, b: { back: 'a' }, c: {} }
		expect(status(views(lost, home, ['b.back'])))
			.toEqual(['fail', 'fail'])
		expect(status(views(lost, home, ['a.slip'])))
			.toEqual(['fail', 'pass'])
	})

	it('takes the worst and the best of the uncertain edges for a response', () => {
		const done = { kind: 'response', assert: state('d'), within: 2 } as const
		const fork = { a: { go: 'b' }, b: { end: 'd', loop: 'b' }, d: {} }
		// 多一條邊就可能繞不出去；少一條邊就可能停在半路。
		expect(views(fork, done, ['b.loop']))
			.toMatchObject({ pessimistic: { status: 'fail', witness: { continuation: ['go', 'loop'], reason: 'deadline' } }, optimistic: { status: 'pass' } })
		expect(views({ a: { go: 'b' }, b: { end: 'd' }, d: {} }, done, ['b.end']))
			.toMatchObject({ pessimistic: { status: 'fail', witness: { continuation: ['go'], target: { m: 'b' }, reason: 'dead-end' } }, optimistic: { status: 'pass' } })
		// 不確定的邊有好幾條時，挑得到一條走得到的就不能說不成立。
		expect(status(views(fork, done, ['b.end', 'b.loop'])))
			.toEqual(['fail', 'pass'])
		expect(status(views(fork, done, ['b.end'])))
			.toEqual(['fail', 'fail'])
	})

	it('reads enabled and deadEnd in both directions, through not, implies and observables', () => {
		const enabled = { kind: 'enabled', event: 'go' } as const
		const ended = { kind: 'deadEnd' } as const
		for (const assertion of [enabled, { kind: 'not', of: ended }, { kind: 'implies', if: ended, then: state('b') }] as const) {
			expect(status(views({ a: { go: 'b' }, b: {} }, { kind: 'invariant', when: state('a'), assert: assertion }, ['a.go'])))
				.toEqual(['fail', 'pass'])
			expect(status(views({ a: { go: 'b' }, b: {} }, { kind: 'invariant', when: state('a'), assert: { kind: 'not', of: assertion } }, ['a.go'])))
				.toEqual(['fail', 'pass'])
		}
		// `when` 也不確定：可能要看，但不一定。
		expect(status(views({ a: { go: 'b' }, b: {} }, { kind: 'invariant', when: enabled, assert: state('b') }, ['a.go'])))
			.toEqual(['fail', 'pass'])
		// observable 裡的 `deadEnd` 也看另一邊：不確定的邊在時不成立。
		const stuck = valid({ ...machine({ a: { go: 'b' }, b: {} }), observables: { stuck: ended }, assertions: { test: { kind: 'invariant', when: state('a'), assert: { kind: 'observable', name: 'stuck' } } } })
		expect((['pessimistic', 'optimistic'] as const).map(view => verifyLifecycleAssertions(stuck, { uncertain: { view, transition: () => true } }).results[0]!.status))
			.toEqual(['fail', 'pass'])
		// 同一個 observable 正著讀和反著讀是兩個答案。
		const both = { ...machine({ a: { go: 'b' }, b: {} }), observables: { open: enabled }, assertions: { test: { kind: 'invariant', when: state('a'), assert: { kind: 'any', of: [{ kind: 'all', of: [{ kind: 'observable', name: 'open' }, state('b')] }, { kind: 'not', of: { kind: 'observable', name: 'open' } }] } } } } as const satisfies LifecycleConfig
		const read = (view: 'pessimistic' | 'optimistic') => verifyLifecycleAssertions(valid(both), { uncertain: { view, transition: () => true } }).results[0]!.status
		expect([read('pessimistic'), read('optimistic')])
			.toEqual(['fail', 'pass'])
	})

	it('gives the plain results when no edge is uncertain', () => {
		for (const assertion of [invariant({ kind: 'not', of: state('b') }), { kind: 'reachability', assert: state('b') }, { kind: 'recoverability', assert: state('b') }, { kind: 'response', assert: state('b'), within: 1 }] as const) {
			const plain = one(machine(line), assertion)
			expect(views(line, assertion, []))
				.toEqual({ pessimistic: plain, optimistic: plain })
		}
	})

	it('never settles what some choice of the uncertain edges contradicts', () => {
		const names = ['a', 'b', 'c', 'd']
		const events = ['x', 'y', 'z']
		const atom = fc.oneof(fc.constantFrom(...names)
			.map(name => state(name)), fc.constantFrom(...events)
			.map((event): SnapshotPredicate => ({ kind: 'enabled', event })), fc.constant<SnapshotPredicate>({ kind: 'deadEnd' }))
		const predicate = fc.oneof(atom, atom.map((of): SnapshotPredicate => ({ kind: 'not', of })), fc.tuple(atom, atom)
			.map(([left, right]): SnapshotPredicate => ({ kind: 'implies', if: left, then: right })), fc.tuple(atom, atom)
			.map(([left, right]): SnapshotPredicate => ({ kind: 'any', of: [left, right] })))
		const edges = fc.array(fc.tuple(fc.constantFrom('certain', 'uncertain', 'uncertain', 'removed', 'none'), fc.constantFrom(...names)), { minLength: 12, maxLength: 12 })
		let settled = 0
		let exact = 0
		fc.assert(fc.property(edges, predicate, predicate, fc.integer({ min: 0, max: 3 }), (list, when, assert, within) => {
			const graph: Record<string, Record<string, string>> = Object.fromEntries(names.map(name => [name, {}]))
			const uncertain: string[] = []
			const removed: string[] = []
			list.forEach(([kind, to], index) => {
				const from = names[Math.floor(index / 3)]!
				const event = events[index % 3]!
				// 每個事件都要宣告：沒有這條邊的接到自己、再拿掉。
				graph[from]![event] = kind === 'none' ? from : to
				if (kind === 'uncertain')
					uncertain.push(`${from}.${event}`)
				if (kind === 'removed' || kind === 'none')
					removed.push(`${from}.${event}`)
			})
			for (const assertion of [
				{ kind: 'invariant', when, assert },
				{ kind: 'transition', when, assert },
				{ kind: 'reachability', assert },
				{ kind: 'recoverability', when, assert },
				{ kind: 'recoverability', when, assert, within },
				{ kind: 'response', when, assert, within },
			] as const satisfies readonly LifecycleAssertion[]) {
				const definition = valid({ ...machine(graph), assertions: { test: assertion } })
				const outcomes = new Set<string>()
				for (let choice = 0; choice < 2 ** uncertain.length; choice++) {
					const gone = [...removed, ...uncertain.filter((_, index) => (choice >> index) % 2 === 0)]
					outcomes.add(verifyLifecycleAssertions(definition, { allowTransition: ({ snapshot, event }) => !gone.includes(`${at(snapshot)}.${event}`) }).results[0]!.status)
				}
				const { pessimistic, optimistic } = views(graph, assertion, uncertain, removed)
				if (pessimistic.status === 'pass') {
					expect([...outcomes])
						.toEqual(['pass'])
				}
				if (optimistic.status === 'fail') {
					expect([...outcomes])
						.toEqual(['fail'])
				}
				// 反過來：不看可用事件的謂詞，找一個快照或一條邊的義務沒有漏掉確定的答案。
				if (!/enabled|deadEnd/u.test(JSON.stringify(assertion)) && ['invariant', 'transition', 'reachability'].includes(assertion.kind)) {
					expect(outcomes.size === 1)
						.toBe(pessimistic.status === 'pass' || optimistic.status === 'fail')
					exact++
				}
				if (uncertain.length > 0 && (pessimistic.status === 'pass' || optimistic.status === 'fail'))
					settled++
				// 確定的反例只走確定的邊。
				if (optimistic.status === 'fail' && optimistic.witness && 'events' in optimistic.witness) {
					let from = 'a'
					for (const event of optimistic.witness.events) {
						expect(uncertain)
							.not.toContain(`${from}.${event}`)
						from = graph[from]![event]!
					}
				}
			}
		}), { seed: 20261228, numRuns: 300 })
		expect(settled)
			.toBeGreaterThan(300)
		expect(exact)
			.toBeGreaterThan(50)
	}, 60_000)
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
	it('rejects each malformed field before reference resolution', () => {
		const atom = { kind: 'state', is: 'off' }
		const cases = [
			{ kind: 'unknown' },
			{ kind: 'invariant', assert: null },
			{ kind: 'invariant', when: null, assert: atom },
			{ kind: 'invariant', when: { kind: 'unknown' }, assert: atom },
			{ kind: 'reachability', assert: { kind: 'signal', signal: 'pulse' } },
			{ kind: 'reachability', assert: { kind: 'unknown' } },
			{ kind: 'transition', assert: { kind: 'signal', signal: false } },
			{ kind: 'transition', assert: { kind: 'signal', signal: 'pulse', count: '1' } },
			{ kind: 'transition', assert: { kind: 'unchanged', member: false } },
			{ kind: 'invariant', assert: { kind: 'state', is: 1 } },
			{ kind: 'invariant', assert: { kind: 'state', is: 'off', member: false } },
			{ kind: 'invariant', assert: { kind: 'state', is: 'off', extra: true } },
			{ kind: 'invariant', assert: { kind: 'enabled', event: 1 } },
			{ kind: 'invariant', assert: { kind: 'enabled', event: 'flip', member: false } },
			{ kind: 'invariant', assert: { kind: 'enabled', event: 'flip', extra: true } },
			{ kind: 'invariant', assert: { kind: 'final', member: false } },
			{ kind: 'invariant', assert: { kind: 'deadEnd', member: false } },
			{ kind: 'invariant', assert: { kind: 'all', of: [atom, { kind: 'unknown' }] } },
			{ kind: 'invariant', assert: { kind: 'all', of: [atom], extra: true } },
			{ kind: 'invariant', assert: { kind: 'all', of: {} } },
			{ kind: 'invariant', assert: { kind: 'implies', if: atom } },
			{ kind: 'invariant', assert: { kind: 'implies', if: atom, then: null } },
			{ kind: 'invariant', assert: { kind: 'implies', if: null, then: atom } },
			{ kind: 'invariant', assert: { kind: 'implies', if: atom, then: atom, extra: true } },
		]
		for (const assertion of cases) {
			parity({ bad: assertion }, false)
			expect(compileConfig({ ...bit, assertions: { bad: assertion } }))
				.toMatchObject({
					compiled: false,
					phase: 'structure',
					diagnostics: [
						{ code: 'INVALID_ASSERTION', path: ['assertions', 'bad'], message: 'Invalid assertion or predicate structure.' },
					],
				})
		}
		expect(compileConfig({ ...bit, assertions: null }))
			.toMatchObject({
				compiled: false,
				phase: 'structure',
				diagnostics: [
					{ code: 'INVALID_ASSERTION', path: ['assertions'], message: 'Expected an assertion map.' },
				],
			})
		expect(compileConfig({ ...bit, assertions: { z: cases[0], a: cases[1] } }))
			.toMatchObject({
				diagnostics: [{ path: ['assertions', 'a'] }, { path: ['assertions', 'z'] }],
			})
	})

	it('matches generated malformed JSON and nested predicate shapes', () => {
		const atom = fc.oneof(fc.jsonValue(), fc.record({ kind: fc.constantFrom('state', 'enabled', 'signal', 'final', 'unchanged', 'deadEnd'), member: fc.string(), is: fc.string(), event: fc.string(), signal: fc.string(), count: fc.integer() }, { requiredKeys: ['kind'] }))
		const p = fc.oneof(atom, fc.record({ kind: fc.constantFrom('all', 'any'), of: fc.array(atom, { maxLength: 4 }) }), fc.record({ kind: fc.constant('implies'), if: atom, then: atom }), fc.record({ kind: fc.constant('not'), of: atom }))
		const a = fc.record({ kind: fc.constantFrom('invariant', 'transition', 'reachability'), event: fc.string(), when: p, assert: p }, { requiredKeys: ['kind', 'assert'] })
		fc.assert(fc.property(fc.oneof(fc.jsonValue(), fc.dictionary(fc.string({ maxLength: 6 }), a, { maxKeys: 3 })), value => parity(value)), { seed: 20261205, numRuns: 500 })
	})
})
