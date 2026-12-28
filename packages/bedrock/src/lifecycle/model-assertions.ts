import type { LifecycleAssertion, TransitionPredicate } from './config'
import type { ValidLifecycleDefinition, VerifiedModel } from './model-definition'
import type { LifecycleSnapshot, TransitionResult } from './model-engine'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { getAssertionModels } from './model-definition'
import { evaluateTransition, snapshotKey } from './model-engine'
import { compareWitness, partition } from './model-factorization'
import { predicateDependencies, testPredicate } from './model-predicates'

export interface LifecycleAssertionLimits {
	readonly maxWork: number
	readonly maxSnapshots: number
	readonly maxTransitions: number
}
/** 一條要探索的根事件邊：宣告的路徑（最上層是空陣列，巢狀是 `['defs', 名稱, …]`）、邊的起點快照和事件名稱。 */
export interface LifecycleTransitionQuery {
	readonly declaration: readonly string[]
	readonly snapshot: LifecycleSnapshot
	readonly event: string
}
export interface LifecycleAssertionOptions {
	readonly analysis?: Partial<LifecycleAssertionLimits>
	/**
	 * 邊的過濾：回傳 false 的邊不探索，分析只看剩下的子圖（可達、轉換、未來的義務都一樣）。可用的事件全部被濾掉的快照沒有
	 * 後繼，所以「之後一定會」的義務在那裡是卡住。狀態的謂詞（`enabled`、`deadEnd`）沒有選 member 時也照過濾之後的可用事件判斷：被濾掉的事件
	 * 在那個快照不算可用，不是終點、可用的事件全部被濾掉的快照是 `deadEnd`；選了 member 的照 member 本身的模型判斷。給了過濾時
	 * 不做因式分解和閒置圖的加速，每個宣告都探索完整的可達圖。過濾必須是決定性的純函數。
	 */
	readonly allowTransition?: (transition: LifecycleTransitionQuery) => boolean
	/**
	 * 有的邊不知道存不存在：`transition` 對 `allowTransition` 留下的邊回傳 true 的那些。每一條各自可能在、可能不在，所以一次只問一邊：
	 * - `pessimistic`：`pass` 是不管不確定的邊在不在都成立；`fail` 只是不能確定，附的是可能的反例。
	 * - `optimistic`：`fail` 是不管不確定的邊在不在都不成立，附的反例只走確定的邊；`pass` 只是不能確定（`reachability` 附可能走得到的路）。
	 *
	 * 找反例的義務（`reachability` 以外）在 `pessimistic` 探索全部的邊、在 `optimistic` 只探索確定的邊；`reachability` 相反。每種義務怎麼算見 README。
	 * 兩邊都沒有給確定的答案時，不一定真的有一種「在、不在」的組合讓結論不同（不確定的邊當成彼此無關）。過濾必須是決定性的純函數。
	 */
	readonly uncertain?: Readonly<{ transition: (transition: LifecycleTransitionQuery) => boolean, view: 'pessimistic' | 'optimistic' }>
}
export interface LifecycleAssertionStatistics {
	readonly work: number
	readonly exploredSnapshots: number
	readonly exploredTransitions: number
}
export type LifecycleAssertionWitness
	= | { readonly events: readonly string[], readonly snapshot: LifecycleSnapshot, readonly minimumSteps?: number | null }
		| { readonly events: readonly string[], readonly snapshot: LifecycleSnapshot, readonly continuation: readonly string[], readonly target: LifecycleSnapshot, readonly reason: 'deadline' | 'dead-end' }
		| { readonly events: readonly string[], readonly transition: TransitionResult['transition'], readonly signals: readonly string[] }

interface AssertionIdentity {
	readonly path: readonly string[]
	readonly kind: LifecycleAssertion['kind']
}
export type LifecycleAssertionResult = AssertionIdentity & (
	| { readonly status: 'pass', readonly applicability?: 'matched' | 'none', readonly witness?: LifecycleAssertionWitness, readonly maximumSteps?: number | null }
	| { readonly status: 'fail', readonly witness?: LifecycleAssertionWitness }
	| { readonly status: 'incomplete', readonly reason: 'work' | 'depth' | 'macrostep' | 'snapshots' | 'transitions' }
)
export interface LifecycleAssertionReport {
	/** 已知的失敗優先於 incomplete；剩下的義務要看個別的結果。 */
	readonly status: 'pass' | 'fail' | 'incomplete'
	readonly results: readonly LifecycleAssertionResult[]
	readonly statistics: LifecycleAssertionStatistics
}

const defaults: LifecycleAssertionLimits = Object.freeze({ maxWork: 10_000_000, maxSnapshots: 50_000, maxTransitions: 250_000 })

type Limit = Extract<LifecycleAssertionResult, { status: 'incomplete' }>['reason']
class AnalysisLimit extends Error {
	constructor(readonly reason: Limit) {
		super('Assertion analysis budget exhausted.')
	}
}

function limitsOf(options: LifecycleAssertionOptions): LifecycleAssertionLimits {
	const limits = { ...defaults, ...options.analysis }
	for (const key of Object.keys(defaults) as (keyof LifecycleAssertionLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid assertion analysis limit: ${key}`)
	}
	return limits
}

interface Entry {
	readonly snapshot: LifecycleSnapshot
	readonly previous: Entry | undefined
	readonly event: string | undefined
}
interface Counters {
	exploredSnapshots: number
	exploredTransitions: number
}

interface AnalysisScope {
	readonly alphabet?: ReadonlySet<string>
	readonly observed?: ReadonlySet<string>
}

type EdgeFilter = ((snapshot: LifecycleSnapshot, event: string) => boolean) | undefined

/** 探索哪些邊、謂詞照哪些邊看。沒有不確定的邊時（沒有 `view`）`possible` 和 `certain` 相同。 */
interface Edges {
	readonly possible: EdgeFilter
	readonly certain: EdgeFilter
	readonly view?: 'pessimistic' | 'optimistic'
}

/** `when` 是「可能成立」就要看（悲觀）還是「一定成立」才看（樂觀）；`assert` 相反。 */
function predicateEdges({ possible, certain, view }: Edges, part: 'when' | 'assert') {
	if (!view)
		return { allow: possible }
	return (part === 'when') === (view === 'pessimistic') ? { allow: possible, opposite: certain } : { allow: certain, opposite: possible }
}

/** 義務要在哪些快照上看：悲觀時是可能走得到的，樂觀時是一定走得到的；`reachability` 找的是成立的那一個，相反。 */
function exploredEdges({ possible, certain, view }: Edges, kind: LifecycleAssertion['kind']): EdgeFilter {
	return (kind === 'reachability') === (view === 'pessimistic') ? certain : possible
}

/**
 * Only an ungated composition has the exact product decomposition. Keep
 * every referenced member's group and every observed event's routing group.
 * Root-wide deadEnd depends on all groups. Whole-snapshot unchanged and
 * signal observations depend on the active event group, not on omitted
 * coordinates (which cannot change during that macrostep).
 */
function analysisScopes(verified: VerifiedModel, assertion: LifecycleAssertion, budget: EngineBudget): readonly AnalysisScope[] {
	const { model } = verified
	if (model.kind !== 'composition' || model.finalMembers)
		return [{}]
	const wildcard = assertion.kind === 'transition' && assertion.event === undefined
	// For small models, a single explicit traversal is cheaper than repeated
	// projections of the same graph. This is only a private work heuristic.
	if (wildcard && verified.reachable.count() <= 256n)
		return [{}]
	const predicates: TransitionPredicate[] = [assertion.assert]
	if (assertion.kind !== 'reachability' && assertion.when)
		predicates.push(assertion.when)
	const { members, events, all } = predicateDependencies(model, predicates, budget)
	if (assertion.kind === 'transition' && assertion.event !== undefined)
		events.add(assertion.event)
	if (all)
		return [{}]
	const factors = partition(model, budget)
	if (!factors)
		return [{}]
	const relevant = new Set<string>()
	for (const factor of factors) {
		budget.consume()
		const memberMatch = factor.members.some((member) => {
			budget.consume()
			return members.has(member)
		})
		const eventMatch = factor.events.some((event) => {
			budget.consume()
			return events.has(event)
		})
		if (memberMatch || eventMatch) {
			for (const event of factor.events) {
				budget.consume()
				relevant.add(event)
			}
		}
	}
	if (!wildcard)
		return [{ alphabet: relevant }]
	if (relevant.size === model.eventNames.size)
		return [{}]
	// Check each disjoint event alphabet separately. Every legal edge belongs
	// to exactly one such case. Keep its group and the predicate dependencies.
	// Merge the shortest counterexamples only after all cases are conclusive.
	const scopes: AnalysisScope[] = []
	for (const factor of factors) {
		budget.consume()
		if (!factor.events.length)
			continue
		budget.consume(relevant.size + 2 * factor.events.length)
		scopes.push({ alphabet: new Set([...relevant, ...factor.events]), observed: new Set(factor.events) })
	}
	return scopes.length ? scopes : [{}]
}

function witness(entry: Entry, budget: EngineBudget, event?: string): readonly string[] {
	const path = event === undefined ? [] : [event]
	while (entry.previous) {
		budget.consume()
		path.push(entry.event!)
		entry = entry.previous
	}
	return Object.freeze(path.reverse())
}

type Verdict = (
	| { readonly status: 'pass', readonly applicability?: 'matched' | 'none', readonly witness?: LifecycleAssertionWitness, readonly maximumSteps?: number | null }
	| { readonly status: 'fail', readonly witness?: LifecycleAssertionWitness }
)

function analyzeScope(verified: VerifiedModel, assertion: LifecycleAssertion, scope: AnalysisScope, limits: LifecycleAssertionLimits, budget: EngineBudget, counters: Counters, edges: Edges): Verdict {
	const allow = exploredEdges(edges, assertion.kind)
	const whenEdges = predicateEdges(edges, 'when')
	const assertEdges = predicateEdges(edges, 'assert')
	budget.consume()
	const { model, initial } = verified
	const queue: Entry[] = []
	const seen = new Set<string>()
	let matched = false
	function discover(snapshot: LifecycleSnapshot, previous: Entry | undefined, event: string | undefined): Verdict | undefined {
		const key = snapshotKey(snapshot, budget)
		if (seen.has(key))
			return
		if (counters.exploredSnapshots >= limits.maxSnapshots)
			throw new AnalysisLimit('snapshots')
		counters.exploredSnapshots++
		const entry: Entry = { snapshot, previous, event }
		seen.add(key)
		queue.push(entry)
		const ctx = { snapshot, ...assertEdges }
		if (assertion.kind === 'reachability') {
			if (testPredicate(model, assertion.assert, ctx, budget))
				return { status: 'pass', witness: Object.freeze({ events: witness(entry, budget), snapshot }) }
		}
		else if (assertion.kind === 'invariant' && (!assertion.when || testPredicate(model, assertion.when, { snapshot, ...whenEdges }, budget))) {
			matched = true
			if (!testPredicate(model, assertion.assert, ctx, budget))
				return { status: 'fail', witness: Object.freeze({ events: witness(entry, budget), snapshot }) }
		}
		return undefined
	}
	const initialVerdict = discover(initial, undefined, undefined)
	if (initialVerdict)
		return initialVerdict
	for (const entry of queue) {
		budget.consume()
		// Reuse verified availability at each representative instead of
		// rescanning the model. Representatives are genuine reachable states.
		const reachable = verified.reachable.lookup(entry.snapshot, budget)
		if (!reachable)
			throw new Error('Expected verified reachable snapshot.')
		const applies = assertion.kind === 'transition' && (!assertion.when || testPredicate(model, assertion.when, { snapshot: entry.snapshot, ...whenEdges }, budget))
		for (const name of reachable.enabled) {
			budget.consume()
			if ((scope.alphabet && !scope.alphabet.has(name)) || (allow && !allow(entry.snapshot, name)))
				continue
			if (counters.exploredTransitions >= limits.maxTransitions)
				throw new AnalysisLimit('transitions')
			counters.exploredTransitions++
			const result = evaluateTransition(model, entry.snapshot, name, budget.macrostep(verified.maxMacrostepWork))
			if (result.status === 'incomplete')
				throw new AnalysisLimit(result.limit)
			if (result.status !== 'success')
				throw new Error('Previously verified edge failed.')
			const edge = result.result
			if (applies && assertion.kind === 'transition' && (assertion.event === undefined || assertion.event === name) && (!scope.observed || scope.observed.has(name))) {
				matched = true
				if (!testPredicate(model, assertion.assert, { snapshot: edge.transition.target, edge, ...assertEdges }, budget))
					return { status: 'fail', witness: Object.freeze({ events: witness(entry, budget, name), transition: edge.transition, signals: edge.signals }) }
			}
			const verdict = discover(edge.transition.target, entry, name)
			if (verdict)
				return verdict
		}
	}
	return assertion.kind === 'reachability'
		? { status: 'fail' }
		: { status: 'pass', applicability: matched ? 'matched' : 'none' }
}

interface FutureEntry extends Entry {
	previous: FutureEntry | undefined
	event: string | undefined
	successors: { event: string, to: FutureEntry, certain: boolean }[]
	predecessors: FutureEntry[]
	distance: number
	pending: number
	when: boolean
	/** 可能停在這裡：沒有一條確定的邊（悲觀）。 */
	mayStop: boolean
}

function analyzeFuture(v: VerifiedModel, assertion: Extract<LifecycleAssertion, { kind: 'recoverability' | 'response' }>, limits: LifecycleAssertionLimits, budget: EngineBudget, counters: Counters, edges: Edges): Verdict {
	const universal = assertion.kind === 'response'
	const { possible: allow, certain, view } = edges
	const whenEdges = predicateEdges(edges, 'when')
	const assertEdges = predicateEdges(edges, 'assert')
	// 過濾可能依任何 member 的狀態決定，投影到相關的事件不再精確：探索完整的圖。
	const relevant = allow ? undefined : analysisScopes(v, assertion, budget)[0]!.alphabet

	function step(snapshot: LifecycleSnapshot, event: string) {
		if (counters.exploredTransitions >= limits.maxTransitions)
			throw new AnalysisLimit('transitions')
		counters.exploredTransitions++
		const outcome = evaluateTransition(v.model, snapshot, event, budget.macrostep(v.maxMacrostepWork))
		if (outcome.status === 'incomplete')
			throw new AnalysisLimit(outcome.limit)
		if (outcome.status !== 'success')
			throw new Error('Verified edge failed.')
		return outcome.result.transition.target
	}
	function graph(allowed: ReadonlySet<string> | undefined, idle: boolean) {
		const entries = new Map<string, FutureEntry>()
		const queue: FutureEntry[] = []
		const winning: FutureEntry[] = []
		function discover(snapshot: LifecycleSnapshot, previous?: FutureEntry, event?: string): FutureEntry {
			const key = snapshotKey(snapshot, budget)
			const old = entries.get(key)
			if (old)
				return old
			if (counters.exploredSnapshots >= limits.maxSnapshots)
				throw new AnalysisLimit('snapshots')
			counters.exploredSnapshots++
			const goal = !idle && testPredicate(v.model, assertion.assert, { snapshot, ...assertEdges }, budget)
			const entry: FutureEntry = {
				snapshot,
				previous,
				event,
				successors: [],
				predecessors: [],
				distance: goal ? 0 : Infinity,
				pending: 0,
				when: !idle && (!assertion.when || testPredicate(v.model, assertion.when, { snapshot, ...whenEdges }, budget)),
				mayStop: false,
			}
			entries.set(key, entry)
			queue.push(entry)
			if (goal)
				winning.push(entry)
			return entry
		}
		discover(v.initial)
		for (const e of queue) {
			budget.consume()
			const current = v.reachable.lookup(e.snapshot, budget)
			if (!current)
				throw new Error('Expected verified reachable snapshot.')
			for (const event of current.enabled) {
				budget.consume()
				if ((allowed && !allowed.has(event)) || (allow && !allow(e.snapshot, event)))
					continue
				const target = discover(step(e.snapshot, event), e, event)
				e.successors.push({ event, to: target, certain: !view || certain!(e.snapshot, event) })
			}
			e.pending = e.successors.length
			if (view)
				settleUncertain(e)
			for (const { to } of e.successors)
				to.predecessors.push(e)
			// The idle graph's goal is a local terminal, regardless of
			// the root's unrelated enabled events.
			if (idle && e.pending === 0) {
				e.distance = 0
				winning.push(e)
			}
		}
		for (const e of winning) {
			budget.consume()
			for (const p of e.predecessors) {
				budget.consume()
				if (p.distance !== Infinity)
					continue
				if (universal && (p.mayStop || --p.pending !== 0))
					continue
				p.distance = e.distance + 1
				winning.push(p)
			}
		}
		return queue
	}
	/**
	 * 不確定的邊照對這個義務最壞（悲觀）或最好（樂觀）的情況算進之後的路：
	 * - `recoverability` 有一條路就好：悲觀只算確定的邊，樂觀全部都算。
	 * - `response` 每一條路都要：悲觀全部都算，沒有確定的邊時還可能停在這裡；樂觀只算確定的邊，沒有確定的邊時挑最好的一條不確定的邊。
	 */
	function settleUncertain(e: FutureEntry) {
		const sure = e.successors.filter(next => next.certain)
		if (view === 'pessimistic' && universal)
			e.mayStop = sure.length === 0
		else if (universal ? sure.length > 0 : view === 'pessimistic')
			e.successors = sure
		e.pending = view === 'optimistic' && universal && sure.length === 0 ? 1 : e.successors.length
	}
	/** 樂觀時義務只在只走確定的邊就走得到的快照上看，反例也只走這些邊。 */
	function obligeCertain(start: FutureEntry) {
		const seen = new Set([start])
		const reached = [start]
		for (const e of reached) {
			budget.consume()
			for (const { event, to, certain } of e.successors) {
				budget.consume()
				if (!certain || seen.has(to))
					continue
				seen.add(to)
				to.previous = e
				to.event = event
				reached.push(to)
			}
		}
		return reached
	}
	const explored = graph(relevant, false)
	const queue = view === 'optimistic' ? obligeCertain(explored[0]!) : explored
	const idleStarts: FutureEntry[] = []
	let idleDelay = 0
	if (universal && relevant && v.model.kind === 'composition') {
		for (const factor of partition(v.model, budget) ?? []) {
			budget.consume(1 + factor.events.length)
			if (!factor.events.length || factor.events.some(e => relevant.has(e)))
				continue
			const idle = graph(new Set(factor.events), true)[0]!
			idleStarts.push(idle)
			idleDelay += idle.distance
		}
	}
	let matched = false
	let maximum = 0
	for (const e of queue) {
		budget.consume()
		if (!e.when)
			continue
		matched = true
		const distance = e.distance === 0 ? 0 : e.distance + idleDelay
		if (distance === Infinity || (assertion.within !== undefined && distance > assertion.within)) {
			const events = witness(e, budget)
			const evidence = { events, snapshot: e.snapshot }
			if (assertion.kind === 'recoverability')
				return { status: 'fail', witness: Object.freeze({ ...evidence, minimumSteps: Number.isFinite(e.distance) ? e.distance : null }) }
			const continuation: string[] = []
			let current = e
			let remaining = assertion.within
			let target = e.snapshot
			// Follow the worst idle delay before the relevant continuation.
			// Unlike the proof graph, replay the actual combined snapshot.
			for (const initial of idleStarts) {
				let idle = initial
				while (remaining > 0 && idle.successors.length) {
					budget.consume()
					const next = idle.successors.find((x) => {
						budget.consume()
						return x.to.distance === (idle.distance === Infinity ? Infinity : idle.distance - 1)
					})
					if (!next)
						throw new Error('Expected worst idle continuation.')
					continuation.push(next.event)
					target = step(target, next.event)
					idle = next.to
					remaining--
				}
			}
			while (remaining > 0 && current.successors.length) {
				budget.consume()
				const next = current.successors.find((x) => {
					budget.consume()
					return x.to.distance > remaining - 1
				})
				if (!next && current.mayStop)
					break
				if (!next)
					throw new Error('Expected losing continuation.')
				continuation.push(next.event)
				target = relevant && idleStarts.length ? step(target, next.event) : next.to.snapshot
				current = next.to
				remaining--
			}
			return { status: 'fail', witness: Object.freeze({ ...evidence, continuation: Object.freeze(continuation), target, reason: remaining === 0 ? 'deadline' : 'dead-end' }) }
		}
		maximum = Math.max(maximum, distance)
	}
	return { status: 'pass', applicability: matched ? 'matched' : 'none', maximumSteps: matched ? maximum : null }
}

function analyze(verified: VerifiedModel, assertion: LifecycleAssertion, limits: LifecycleAssertionLimits, budget: EngineBudget, counters: Counters, edges: Edges): Verdict {
	if (assertion.kind === 'recoverability' || assertion.kind === 'response')
		return analyzeFuture(verified, assertion, limits, budget, counters, edges)
	// 過濾可能依任何 member 的狀態決定，因式分解不再精確：只用一個完整的案例。
	const scopes = edges.possible ? [{}] : analysisScopes(verified, assertion, budget)
	if (scopes.length === 1)
		return analyzeScope(verified, assertion, scopes[0]!, limits, budget, counters, edges)
	let failure: Extract<Verdict, { status: 'fail' }> | undefined
	let matched = false
	for (const scope of scopes) {
		const verdict = analyzeScope(verified, assertion, scope, limits, budget, counters, edges)
		if (verdict.status === 'fail') {
			if (failure)
				budget.consume(1 + Math.min(verdict.witness!.events.length, failure.witness!.events.length))
			if (!failure || compareWitness(verdict.witness!.events, failure.witness!.events) < 0)
				failure = verdict
		}
		else if (verdict.applicability === 'matched') {
			matched = true
		}
	}
	return failure ?? { status: 'pass', applicability: matched ? 'matched' : 'none' }
}

/**
 * Verify all declared obligations, once per lexical declaration (including
 * unused definitions). A fresh shared analysis ledger never affects runtime
 * validity. Each result identifies the declaration and local assertion key.
 * `allowTransition` restricts every analysis to the filtered subgraph;
 * `uncertain` marks edges that may or may not exist and picks one bound.
 */
export function verifyLifecycleAssertions(definition: ValidLifecycleDefinition, options: LifecycleAssertionOptions = {}): LifecycleAssertionReport {
	const models = getAssertionModels(definition)
	const limits = limitsOf(options)
	// All verified declarations were compiled with the same depth limit.
	const budget = new EngineBudget(limits.maxWork, models[0]?.limits.maxDepth ?? 128)
	const counters: Counters = { exploredSnapshots: 0, exploredTransitions: 0 }
	const results: LifecycleAssertionResult[] = []
	let exhausted: Limit | undefined
	for (const verified of models) {
		const assertions = verified.model.assertions!
		const declaration = verified.model.path
		const { allowTransition: filter, uncertain } = options
		const allow: EdgeFilter = filter && ((snapshot, event) => filter({ declaration, snapshot, event }))
		const possible: EdgeFilter = allow ?? (uncertain && (() => true))
		const edges: Edges = uncertain
			? { possible, certain: (snapshot, event) => possible!(snapshot, event) && !uncertain.transition({ declaration, snapshot, event }), view: uncertain.view }
			: { possible, certain: possible }
		for (const key of Object.keys(assertions)
			.sort()) {
			const assertion = assertions[key]!
			const identity = { path: Object.freeze([...verified.model.path, 'assertions', key]), kind: assertion.kind }
			let result: LifecycleAssertionResult
			if (exhausted) {
				result = { ...identity, status: 'incomplete', reason: exhausted }
			}
			else {
				try {
					result = { ...identity, ...analyze(verified, assertion, limits, budget, counters, edges) }
				}
				catch (error) {
					if (!(error instanceof AnalysisLimit) && !(error instanceof EngineBudgetExceeded))
						throw error
					exhausted = error instanceof AnalysisLimit ? error.reason : error.limit
					result = { ...identity, status: 'incomplete', reason: exhausted }
				}
			}
			results.push(Object.freeze(result))
		}
	}
	const status = results.some(result => result.status === 'fail') ? 'fail' : exhausted ? 'incomplete' : 'pass'
	return Object.freeze({ status, results: Object.freeze(results), statistics: Object.freeze({ work: budget.used, ...counters }) })
}
