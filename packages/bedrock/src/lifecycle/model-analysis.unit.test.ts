import type { CompositionConfig, FSMConfig, LifecycleConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import type { LifecycleSnapshot } from './model-engine'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { findLifecycleStatesUnableToFinish, foldLifecycle, getLifecycleEnabledEventTable, getLifecycleReachableProjections, hasLifecycleStateChangingTransition, replayLifecycleEvents } from './index'
import { defineLifecycle, defineWithStrategy } from './model-definition'
import { getEnabledEvents, getInitialState, getReachableStateCount, getReachableStates, getReachableTransitions, isFinalState, transition } from './model-graph'

// 可達圖上的分析（可用事件表、改變狀態的轉換、限定事件的可完成性、投影、折疊、重放）：每一項都和只用既有公開 API
// （getReachableStates、getReachableTransitions、getEnabledEvents、isFinalState、transition）寫的參考做法比對，參考做法用不同的
// 演算法（例如往前找，而不是反向找），在明確和分解兩種可達索引上各比一次。

function valid(config: LifecycleConfig, strategy: 'auto' | 'explicit' | 'factorized' = 'auto'): ValidLifecycleDefinition {
	const definition = defineWithStrategy(config, {}, strategy)
	if (!definition.valid)
		throw new Error(`invalid test model: ${JSON.stringify(definition.diagnostics)}`)
	return definition
}

/** 鍵依名稱排序的穩定字串，比較快照用。 */
function key(snapshot: LifecycleSnapshot): string {
	const sortedNode = (node: string | LifecycleSnapshot): unknown => typeof node === 'string'
		? node
		: Object.keys(node)
				.sort()
				.map(name => [name, sortedNode(node[name]!)])
	return JSON.stringify(sortedNode(snapshot))
}

// ---- 隨機模型 ----

const LOCAL_EVENTS = ['a', 'b', 'c'] as const
const ROOT_EVENTS = ['p', 'q', 'r', 's'] as const

interface FsmSpec {
	readonly finals: readonly boolean[]
	readonly moves: readonly (readonly (number | null)[])[]
}

const fsmSpec: fc.Arbitrary<FsmSpec> = fc.integer({ min: 1, max: 4 })
	.chain(n => fc.record({
		finals: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
		moves: fc.array(fc.array(fc.option(fc.integer({ min: 0, max: n - 1 }), { nil: null }), { minLength: 3, maxLength: 3 }), { minLength: n, maxLength: n }),
	}))

function fsm(id: string, spec: FsmSpec, events: readonly string[]): FSMConfig {
	const states: Record<string, FSMConfig['states'][string]> = {}
	spec.moves.forEach((moves, index) => {
		if (index > 0 && spec.finals[index]) {
			states[`s${index}`] = { type: 'final' }
			return
		}
		const on: Record<string, string> = {}
		moves.forEach((target, event) => {
			if (target !== null)
				on[events[event]!] = `s${target}`
		})
		states[`s${index}`] = { on }
	})
	return { kind: 'fsm', id, initial: 's0', states }
}

const compositionArb: fc.Arbitrary<CompositionConfig> = fc.record({
	members: fc.array(fsmSpec, { minLength: 2, maxLength: 3 }),
	routing: fc.array(fc.array(fc.option(fc.integer({ min: 0, max: 2 }), { nil: null }), { minLength: 3, maxLength: 3 }), { minLength: ROOT_EVENTS.length, maxLength: ROOT_EVENTS.length }),
	final: fc.boolean(),
})
	.map(({ members, routing, final }) => {
		const events: Record<string, { member: string, event: string }[]> = {}
		routing.forEach((destinations, index) => {
			const list = destinations.flatMap((local, member) => local === null || member >= members.length ? [] : [{ member: `m${member}`, event: LOCAL_EVENTS[local]! }])
			if (list.length > 0)
				events[ROOT_EVENTS[index]!] = list
		})
		return {
			kind: 'composition',
			id: 'root',
			defs: Object.fromEntries(members.map((spec, index) => [`d${index}`, fsm(`d${index}`, spec, LOCAL_EVENTS)])),
			members: Object.fromEntries(members.map((_, index) => [`m${index}`, `d${index}`])),
			events,
			...(final ? { finalMembers: ['m0'] } : {}),
		}
	})

/** 合法的隨機模型（根是 FSM 或合成）；不合法的丟掉。 */
const modelArb: fc.Arbitrary<LifecycleConfig> = fc.oneof(fsmSpec.map(spec => fsm('root', spec, ROOT_EVENTS)), compositionArb)
	.filter(config => defineLifecycle(config).valid)

const strategies = ['explicit', 'factorized'] as const

/** 根的可用事件名稱（參考做法：從每個可達快照的可用事件收集，再加上一個從來不能發生的名稱以外的宣告事件）。 */
function rootEventNames(config: LifecycleConfig): string[] {
	if (config.kind === 'composition')
		return Object.keys(config.events ?? {})
	return [...new Set(Object.values(config.states)
		.flatMap(state => Object.keys(state.on ?? {})))]
}

// ---- 參考做法 ----

function oracleTable(definition: ValidLifecycleDefinition) {
	return [...getReachableStates(definition)].map(snapshot => ({
		snapshot,
		final: isFinalState(definition, snapshot),
		transitions: getEnabledEvents(definition, snapshot)
			.map(event => ({ event, target: transition(definition, snapshot, event)!.transition.target })),
	}))
}

/** 往前找：從每個可達快照只用 `events` 走，看走不走得到 final。 */
function oracleUnableToFinish(definition: ValidLifecycleDefinition, events: ReadonlySet<string>): LifecycleSnapshot[] {
	return [...getReachableStates(definition)].filter((start) => {
		const seen = new Set([key(start)])
		const queue = [start]
		while (queue.length > 0) {
			const snapshot = queue.shift()!
			if (isFinalState(definition, snapshot))
				return false
			for (const event of getEnabledEvents(definition, snapshot)) {
				if (!events.has(event))
					continue
				const target = transition(definition, snapshot, event)!.transition.target
				if (!seen.has(key(target))) {
					seen.add(key(target))
					queue.push(target)
				}
			}
		}
		return true
	})
}

describe('lifecycle analyses agree with the public graph API on random models', () => {
	it('lists the enabled event table exactly as the reachable states, enabled events and transitions', () => {
		fc.assert(fc.property(modelArb, (config) => {
			for (const strategy of strategies) {
				const definition = valid(config, strategy)
				const table = getLifecycleEnabledEventTable(definition)
				expect(table)
					.toEqual({ status: 'complete', rows: oracleTable(definition) })
			}
		}), { numRuns: 150 })
	})

	it('finds a state-changing transition exactly when some reachable transition changes the snapshot', () => {
		fc.assert(fc.property(modelArb, (config) => {
			for (const strategy of strategies) {
				const definition = valid(config, strategy)
				const expected = [...getReachableTransitions(definition)].some(({ transition: edge }) => key(edge.source) !== key(edge.target))
				expect(hasLifecycleStateChangingTransition(definition))
					.toEqual({ status: 'complete', found: expected })
			}
		}), { numRuns: 150 })
	})

	it('finds the reachable states that cannot reach final with only the given events, searching forward instead of backward', () => {
		fc.assert(fc.property(modelArb, fc.subarray([...ROOT_EVENTS]), (config, wanted) => {
			const names = new Set(rootEventNames(config))
			const events = wanted.filter(event => names.has(event))
			for (const strategy of strategies) {
				const definition = valid(config, strategy)
				expect(findLifecycleStatesUnableToFinish(definition, { events }))
					.toEqual({ status: 'complete', states: oracleUnableToFinish(definition, new Set(events)) })
			}
		}), { numRuns: 150 })
	})

	it('projects reachable snapshots onto members, optionally where an event can happen, without duplicates and in first-seen order', () => {
		fc.assert(fc.property(modelArb, fc.integer({ min: 0, max: ROOT_EVENTS.length }), fc.boolean(), (config, pick, reversed) => {
			const names = rootEventNames(config)
			const whenEnabled = pick < names.length ? names[pick] : undefined
			const members = config.kind === 'fsm'
				? [[]]
				: Object.keys(config.members)
						.map(member => [member])
			if (reversed)
				members.reverse()
			for (const strategy of strategies) {
				const definition = valid(config, strategy)
				const expected: string[][] = []
				for (const snapshot of getReachableStates(definition)) {
					if (whenEnabled !== undefined && !getEnabledEvents(definition, snapshot)
						.includes(whenEnabled)) {
						continue
					}
					const projection = members.map(path => path.length === 0 ? snapshot.root as string : snapshot[path[0]!] as string)
					if (!expected.some(item => JSON.stringify(item) === JSON.stringify(projection)))
						expected.push(projection)
				}
				expect(getLifecycleReachableProjections(definition, { members, ...(whenEnabled === undefined ? {} : { whenEnabled }) }))
					.toEqual({ status: 'complete', projections: expected })
			}
		}), { numRuns: 150 })
	})

	it('folds the reachable transitions onto a member with a flat merge, and finds nondeterminism', () => {
		fc.assert(fc.property(modelArb, fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 })), { maxLength: 3 }), fc.integer({ min: 0, max: 2 }), (config, pairs, memberIndex) => {
			const member = config.kind === 'fsm' ? undefined : [Object.keys(config.members)[memberIndex % Object.keys(config.members).length]!]
			const declaration = config.kind === 'fsm' ? config : config.defs![config.members[member![0]!]!] as FSMConfig
			const states = Object.keys(declaration.states)
			// 平坦的對應：粗狀態不再被併掉。
			const merge: Record<string, string> = {}
			for (const [fine, coarse] of pairs) {
				const from = states[fine % states.length]!
				const to = states[coarse % states.length]!
				if (from !== to && !Object.hasOwn(merge, to) && !Object.values(merge)
					.includes(from)) {
					merge[from] = to
				}
			}
			for (const strategy of strategies) {
				const definition = valid(config, strategy)
				const project = (snapshot: LifecycleSnapshot) => {
					const state = member === undefined ? snapshot.root as string : snapshot[member[0]!] as string
					return merge[state] ?? state
				}
				const reachable = [...getReachableStates(definition)]
				const edges: { source: string, target: string, events: string[] }[] = []
				const outcomes: { source: string, event: string, targets: string[] }[] = []
				for (const { transition: edge } of getReachableTransitions(definition)) {
					const [source, target] = [project(edge.source), project(edge.target)]
					const found = edges.find(item => item.source === source && item.target === target)
					if (found)
						found.events = [...new Set([...found.events, edge.event])].sort()
					else edges.push({ source, target, events: [edge.event] })
					const outcome = outcomes.find(item => item.source === source && item.event === edge.event)
					if (outcome)
						outcome.targets = [...new Set([...outcome.targets, target])].sort()
					else outcomes.push({ source, event: edge.event, targets: [target] })
				}
				expect(foldLifecycle(definition, { ...(member === undefined ? {} : { member }), merge }))
					.toEqual({
						status: 'complete',
						initial: project(getInitialState(definition)),
						states: [...new Set(reachable.map(project))],
						finals: [...new Set(reachable.filter(snapshot => isFinalState(definition, snapshot))
							.map(project))],
						edges,
						nondeterministic: outcomes.filter(item => item.targets.length > 1),
					})
			}
		}), { numRuns: 150 })
	})

	it('replays event sequences exactly as stepping with transition()', () => {
		fc.assert(fc.property(modelArb, fc.array(fc.constantFrom(...ROOT_EVENTS, 'nope'), { maxLength: 8 }), (config, events) => {
			for (const strategy of strategies) {
				const definition = valid(config, strategy)
				let snapshot = getInitialState(definition)
				let expected: unknown
				for (const [step, event] of events.entries()) {
					const result = transition(definition, snapshot, event)
					if (!result) {
						expected = { status: 'blocked', step, event, snapshot, enabled: getEnabledEvents(definition, snapshot) }
						break
					}
					snapshot = result.transition.target
				}
				expect(replayLifecycleEvents(definition, events))
					.toEqual(expected ?? { status: 'walked', snapshot })
			}
		}), { numRuns: 150 })
	})
})

/** 讓 `done(maxWork)` 成立的最小工作量（成立與否對工作量單調）：先倍增，再二分。 */
function minimalWork(done: (maxWork: number) => boolean): number {
	let high = 1
	while (!done(high))
		high *= 2
	let low = 0
	while (low < high) {
		const middle = Math.floor((low + high) / 2)
		if (done(middle))
			high = middle
		else low = middle + 1
	}
	return low
}

// ---- 具體的模型 ----

const workflow = valid({
	kind: 'fsm',
	id: 'workflow',
	initial: 'idle',
	states: {
		idle: { on: { start: 'running', stall: 'stuck' } },
		running: { on: { stop: 'idle', retry: 'running', finish: 'done' } },
		done: { type: 'final' },
		stuck: { on: { poke: 'stuck' } },
	},
})

/** 兩個互不相干的開關：分解計算的可達索引。 */
function switches(count: number): CompositionConfig {
	const members = Array.from({ length: count }, (_, index) => `m${index}`)
	return {
		kind: 'composition',
		id: 'switches',
		defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } },
		members: Object.fromEntries(members.map(member => [member, 'toggle'])),
		events: Object.fromEntries(members.map(member => [`flip${member}`, [{ member, event: 'flip' }]])),
	}
}

describe('getLifecycleEnabledEventTable', () => {
	it('lists every reachable snapshot with its final flag and its enabled events in name order, leading to the target snapshot', () => {
		expect(getLifecycleEnabledEventTable(workflow))
			.toEqual({
				status: 'complete',
				rows: [
					{ snapshot: { workflow: 'idle' }, final: false, transitions: [{ event: 'stall', target: { workflow: 'stuck' } }, { event: 'start', target: { workflow: 'running' } }] },
					{ snapshot: { workflow: 'stuck' }, final: false, transitions: [{ event: 'poke', target: { workflow: 'stuck' } }] },
					{ snapshot: { workflow: 'running' }, final: false, transitions: [{ event: 'finish', target: { workflow: 'done' } }, { event: 'retry', target: { workflow: 'running' } }, { event: 'stop', target: { workflow: 'idle' } }] },
					{ snapshot: { workflow: 'done' }, final: true, transitions: [] },
				],
			})
	})

	it('returns frozen rows that reuse the verified snapshots', () => {
		const table = getLifecycleEnabledEventTable(workflow)
		if (table.status !== 'complete')
			throw new Error('expected a table')
		const reachable = [...getReachableStates(workflow)]
		expect(Object.isFrozen(table) && Object.isFrozen(table.rows) && table.rows.every(row => Object.isFrozen(row) && Object.isFrozen(row.transitions) && row.transitions.every(Object.isFrozen)))
			.toBe(true)
		expect(table.rows.map(row => row.snapshot))
			.toEqual(reachable)
		expect(table.rows[0]!.transitions[1]!.target)
			.toBe(table.rows[2]!.snapshot)
	})

	it('rejects a definition that defineLifecycle() did not produce as valid', () => {
		const invalid = defineLifecycle({ kind: 'fsm', id: 'x', initial: 'missing', states: { a: {} } })
		expect(() => getLifecycleEnabledEventTable(invalid as unknown as ValidLifecycleDefinition))
			.toThrow('Expected a valid definition produced by define().')
		expect(() => getLifecycleEnabledEventTable({ ...workflow }))
			.toThrow('Expected a valid definition produced by define().')
	})
})

describe('analysis limits', () => {
	it('counts reachable snapshots before listing them: more than maxSnapshots is incomplete, exactly maxSnapshots is complete', () => {
		const wide = valid(switches(16), 'factorized')
		expect(getReachableStateCount(wide))
			.toBe(65_536n)
		const started = performance.now()
		expect(getLifecycleEnabledEventTable(wide, { analysis: { maxSnapshots: 65_535 } }))
			.toEqual({ status: 'incomplete', reason: 'snapshots' })
		expect(hasLifecycleStateChangingTransition(wide))
			.toEqual({ status: 'incomplete', reason: 'snapshots' })
		expect(findLifecycleStatesUnableToFinish(wide, { events: ['flipm0'] }))
			.toEqual({ status: 'incomplete', reason: 'snapshots' })
		expect(foldLifecycle(wide, { member: ['m0'] }))
			.toEqual({ status: 'incomplete', reason: 'snapshots' })
		expect(getLifecycleReachableProjections(wide, { members: [['m0']] }, { analysis: { maxSnapshots: 65_535 } }))
			.toEqual({ status: 'incomplete', reason: 'snapshots' })
		// 沒有列舉 65,536 個快照。
		expect(performance.now() - started)
			.toBeLessThan(2_000)
		const four = valid(switches(4))
		expect(getLifecycleEnabledEventTable(four, { analysis: { maxSnapshots: 16 } }).status)
			.toBe('complete')
		expect(getLifecycleEnabledEventTable(four, { analysis: { maxSnapshots: 15 } }))
			.toEqual({ status: 'incomplete', reason: 'snapshots' })
		expect(getLifecycleReachableProjections(four, { members: [['m0']] }, { analysis: { maxSnapshots: 16 } }).status)
			.toBe('complete')
		expect(getLifecycleReachableProjections(four, { members: [['m0']] }, { analysis: { maxSnapshots: 15 } }))
			.toEqual({ status: 'incomplete', reason: 'snapshots' })
	})

	it('allows exactly maxTransitions reachable transitions', () => {
		// workflow 有 6 條可達的轉換。
		expect([...getReachableTransitions(workflow)])
			.toHaveLength(6)
		expect(getLifecycleEnabledEventTable(workflow, { analysis: { maxTransitions: 6 } }).status)
			.toBe('complete')
		expect(getLifecycleEnabledEventTable(workflow, { analysis: { maxTransitions: 5 } }))
			.toEqual({ status: 'incomplete', reason: 'transitions' })
		expect(hasLifecycleStateChangingTransition(workflow, { analysis: { maxTransitions: 0 } }))
			.toEqual({ status: 'incomplete', reason: 'transitions' })
	})

	it('charges the shared work budget and reports it as incomplete without partial results', () => {
		expect(getLifecycleEnabledEventTable(workflow, { analysis: { maxWork: 0 } }))
			.toEqual({ status: 'incomplete', reason: 'work' })
		expect(getLifecycleReachableProjections(workflow, { members: [[]] }, { analysis: { maxWork: 0 } }))
			.toEqual({ status: 'incomplete', reason: 'work' })
		// 剛好夠用的工作量：從 0 往上找到第一個完成的上限，少一單位就是 incomplete。
		const enough = minimalWork(maxWork => getLifecycleEnabledEventTable(workflow, { analysis: { maxWork } }).status === 'complete')
		expect(enough)
			.toBeGreaterThan(10)
		expect(getLifecycleEnabledEventTable(workflow, { analysis: { maxWork: enough - 1 } }))
			.toEqual({ status: 'incomplete', reason: 'work' })
		const projections = minimalWork(maxWork => getLifecycleReachableProjections(workflow, { members: [[]] }, { analysis: { maxWork } }).status === 'complete')
		// 每個可達快照扣 1 加上 member 數。
		expect(projections)
			.toBe(4 * 2)
		expect(getLifecycleReachableProjections(workflow, { members: [[], []] }, { analysis: { maxWork: 4 * 3 - 1 } }))
			.toEqual({ status: 'incomplete', reason: 'work' })
		expect(getLifecycleReachableProjections(workflow, { members: [[], []] }, { analysis: { maxWork: 4 * 3 } }).status)
			.toBe('complete')
	})

	it('charges one unit per reachable snapshot on top of reading its key', () => {
		// 一個快照：列舉扣 1，加上快照 key 的兩個節點（根和狀態）。
		const still = valid({ kind: 'fsm', id: 'still', initial: 'a', states: { a: { type: 'final' } } })
		expect(getLifecycleEnabledEventTable(still, { analysis: { maxWork: 3 } }).status)
			.toBe('complete')
		expect(getLifecycleEnabledEventTable(still, { analysis: { maxWork: 2 } }))
			.toEqual({ status: 'incomplete', reason: 'work' })
	})

	it('keeps a separate result for each set of limits on the same definition', () => {
		const definition = valid(switches(3))
		expect(getLifecycleEnabledEventTable(definition, { analysis: { maxTransitions: 1 } }))
			.toEqual({ status: 'incomplete', reason: 'transitions' })
		expect(getLifecycleEnabledEventTable(definition, { analysis: { maxTransitions: 24 } }).status)
			.toBe('complete')
		expect(getLifecycleEnabledEventTable(definition, { analysis: { maxTransitions: 1, maxWork: 9_999_999 } }))
			.toEqual({ status: 'incomplete', reason: 'transitions' })
		expect(getLifecycleEnabledEventTable(definition, { analysis: { maxSnapshots: 7 } }))
			.toEqual({ status: 'incomplete', reason: 'snapshots' })
	})

	it('rejects limits that are not non-negative safe integers', () => {
		for (const name of ['maxWork', 'maxSnapshots', 'maxTransitions']) {
			for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
				const options = { analysis: { [name]: value } }
				expect(() => getLifecycleEnabledEventTable(workflow, options))
					.toThrow(new RangeError(`Invalid lifecycle analysis limit: ${name}`))
				expect(() => replayLifecycleEvents(workflow, [], options))
					.toThrow(RangeError)
				expect(() => getLifecycleReachableProjections(workflow, { members: [[]] }, options))
					.toThrow(RangeError)
			}
		}
	})
})

describe('hasLifecycleStateChangingTransition', () => {
	it('is false when every reachable transition is a self-loop or there is none, true otherwise', () => {
		expect(hasLifecycleStateChangingTransition(workflow))
			.toEqual({ status: 'complete', found: true })
		const loops = valid({ kind: 'fsm', id: 'loops', initial: 'a', states: { a: { on: { tick: 'a', tock: 'a' } } } })
		expect(hasLifecycleStateChangingTransition(loops))
			.toEqual({ status: 'complete', found: false })
		const still = valid({ kind: 'fsm', id: 'still', initial: 'a', states: { a: { type: 'final' } } })
		expect(hasLifecycleStateChangingTransition(still))
			.toEqual({ status: 'complete', found: false })
		// 一條改變狀態的轉換排在自我迴圈後面也找得到。
		const late = valid({ kind: 'fsm', id: 'late', initial: 'a', states: { a: { on: { tick: 'a', zzz: 'b' } }, b: { on: { tick: 'b' } } } })
		expect(hasLifecycleStateChangingTransition(late))
			.toEqual({ status: 'complete', found: true })
	})
})

describe('findLifecycleStatesUnableToFinish', () => {
	const order = valid({
		kind: 'fsm',
		id: 'order',
		initial: 'cart',
		states: {
			cart: { on: { checkout: 'paying', abandon: 'gone' } },
			paying: { on: { paid: 'shipped', declined: 'cart', expire: 'stuck' } },
			shipped: { type: 'final' },
			gone: { type: 'final' },
			stuck: { on: { wait: 'stuck' } },
		},
	})

	it('lists the reachable states from which the given events cannot reach a final state, in reachable order', () => {
		const states = (events: string[]) => {
			const result = findLifecycleStatesUnableToFinish(order, { events })
			return result.status === 'complete' ? result.states.map(snapshot => snapshot.order) : result
		}
		// 可達順序：cart、gone、paying、shipped、stuck。
		expect(states(['checkout', 'paid']))
			.toEqual(['stuck'])
		expect(states(['checkout']))
			.toEqual(['cart', 'paying', 'stuck'])
		expect(states(['abandon']))
			.toEqual(['paying', 'stuck'])
		expect(states([]))
			.toEqual(['cart', 'paying', 'stuck'])
		// 反向找要走好幾步：paying 經由 declined 回到 cart，再 abandon。
		expect(states(['declined', 'abandon']))
			.toEqual(['stuck'])
	})

	it('lists every reachable state when no final state is reachable', () => {
		const loop = valid({ kind: 'fsm', id: 'loop', initial: 'a', states: { a: { on: { go: 'b' } }, b: { on: { go: 'a' } } } })
		expect(findLifecycleStatesUnableToFinish(loop, { events: ['go'] }))
			.toEqual({ status: 'complete', states: [{ loop: 'a' }, { loop: 'b' }] })
	})

	it('rejects events that are not root event names', () => {
		expect(() => findLifecycleStatesUnableToFinish(order, { events: ['paid', 'teleport'] }))
			.toThrow(new RangeError('Unknown root event in events: "teleport".'))
		expect(() => findLifecycleStatesUnableToFinish(order, { events: 'paid' as never }))
			.toThrow(new TypeError('Expected events to be an array of strings.'))
		expect(() => findLifecycleStatesUnableToFinish(order, { events: [1] as never }))
			.toThrow(TypeError)
	})
})

describe('getLifecycleReachableProjections', () => {
	const nested = valid({
		kind: 'composition',
		id: 'outer',
		defs: {
			door: { kind: 'fsm', id: 'door', initial: 'shut', states: { shut: { on: { open: 'ajar' } }, ajar: { on: { close: 'shut' } } } },
			lamp: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } },
			room: {
				kind: 'composition',
				id: 'room',
				members: { light: 'lamp', exit: 'door' },
				events: { toggle: [{ member: 'light', event: 'flip' }], leave: [{ member: 'exit', event: 'open' }], back: [{ member: 'exit', event: 'close' }] },
			},
		},
		members: { front: 'door', inside: 'room' },
		events: {
			enter: [{ member: 'front', event: 'open' }],
			shut: [{ member: 'front', event: 'close' }],
			switch: [{ member: 'inside', event: 'toggle' }],
			out: [{ member: 'inside', event: 'leave' }, { member: 'front', event: 'close' }],
			return: [{ member: 'inside', event: 'back' }],
		},
	})

	it('projects onto nested member paths in the given order, without duplicates', () => {
		const result = getLifecycleReachableProjections(nested, { members: [['inside', 'light'], ['front']] })
		expect(result)
			.toEqual({ status: 'complete', projections: [['off', 'shut'], ['off', 'ajar'], ['on', 'shut'], ['on', 'ajar']] })
		const frozen = result.status === 'complete' && Object.isFrozen(result) && Object.isFrozen(result.projections) && result.projections.every(Object.isFrozen)
		expect(frozen)
			.toBe(true)
		expect(getLifecycleReachableProjections(nested, { members: [['inside', 'exit']] }))
			.toEqual({ status: 'complete', projections: [['shut'], ['ajar']] })
		expect(getLifecycleReachableProjections(nested, { members: [] }))
			.toEqual({ status: 'complete', projections: [[]] })
	})

	it('keeps only the snapshots where the given root event can happen', () => {
		// out 要 front 開著、inside.exit 關著。
		expect(getLifecycleReachableProjections(nested, { members: [['front'], ['inside', 'exit']], whenEnabled: 'out' }))
			.toEqual({ status: 'complete', projections: [['ajar', 'shut']] })
		expect(getLifecycleReachableProjections(nested, { members: [['inside', 'exit']], whenEnabled: 'return' }))
			.toEqual({ status: 'complete', projections: [['ajar']] })
		expect(getLifecycleReachableProjections(workflow, { members: [[]], whenEnabled: 'retry' }))
			.toEqual({ status: 'complete', projections: [['running']] })
		expect(getLifecycleReachableProjections(workflow, { members: [[]] }))
			.toEqual({ status: 'complete', projections: [['idle'], ['stuck'], ['running'], ['done']] })
	})

	it('rejects member paths that do not end at an FSM and unknown events', () => {
		expect(() => getLifecycleReachableProjections(nested, { members: [['inside']] }))
			.toThrow(new RangeError('Expected members[0] to end at an FSM member.'))
		expect(() => getLifecycleReachableProjections(nested, { members: [['front'], []] }))
			.toThrow(new RangeError('Expected members[1] to end at an FSM member.'))
		expect(() => getLifecycleReachableProjections(nested, { members: [['inside', 'nowhere']] }))
			.toThrow(new RangeError('Unknown member in members[0]: "nowhere".'))
		expect(() => getLifecycleReachableProjections(nested, { members: [['front', 'deeper']] }))
			.toThrow(new RangeError('Unknown member in members[0]: "deeper".'))
		expect(() => getLifecycleReachableProjections(workflow, { members: [['workflow']] }))
			.toThrow(new RangeError('Unknown member in members[0]: "workflow".'))
		expect(() => getLifecycleReachableProjections(nested, { members: [['front']], whenEnabled: 'toggle' }))
			.toThrow(new RangeError('Unknown root event in whenEnabled: "toggle".'))
		expect(() => getLifecycleReachableProjections(nested, { members: ['front'] as never }))
			.toThrow(new TypeError('Expected members[0] to be an array of strings.'))
		expect(() => getLifecycleReachableProjections(nested, { members: 'front' as never }))
			.toThrow(new TypeError('Expected members to be an array of member paths.'))
		expect(() => getLifecycleReachableProjections(nested, { members: [['front']], whenEnabled: 3 as never }))
			.toThrow(new TypeError('Expected whenEnabled to be a root event name.'))
	})
})
