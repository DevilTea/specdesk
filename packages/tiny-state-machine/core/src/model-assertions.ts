import type { Assertion, TransitionPredicate } from './config'
import type { CompiledModel } from './model-compiler'
import type { ValidDefinition, VerifiedModel } from './model-definition'
import type { Snapshot, TransitionResult } from './model-engine'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { getAssertionModels } from './model-definition'
import { enabledEvents, evaluateTransition, isFinalSnapshot, snapshotKey } from './model-engine'
import { compareWitness, partition } from './model-factorization'

export interface AssertionLimits {
	readonly maxWork: number
	readonly maxSnapshots: number
	readonly maxTransitions: number
}
export interface AssertionOptions {
	readonly analysis?: Partial<AssertionLimits>
}
export interface AssertionStatistics {
	readonly work: number
	readonly exploredSnapshots: number
	readonly exploredTransitions: number
}
export type AssertionWitness
	= | { readonly events: readonly string[], readonly snapshot: Snapshot }
		| { readonly events: readonly string[], readonly transition: TransitionResult['transition'], readonly signals: readonly string[] }

interface AssertionIdentity {
	readonly path: readonly string[]
	readonly kind: Assertion['kind']
}
export type AssertionResult = AssertionIdentity & (
	| { readonly status: 'pass', readonly applicability?: 'matched' | 'none', readonly witness?: AssertionWitness }
	| { readonly status: 'fail', readonly witness?: AssertionWitness }
	| { readonly status: 'incomplete', readonly reason: 'work' | 'depth' | 'macrostep' | 'snapshots' | 'transitions' }
)
export interface AssertionReport {
	/** Known failures dominate incomplete; inspect individual results for remaining obligations. */
	readonly status: 'pass' | 'fail' | 'incomplete'
	readonly results: readonly AssertionResult[]
	readonly statistics: AssertionStatistics
}

const defaults: AssertionLimits = Object.freeze({ maxWork: 10_000_000, maxSnapshots: 50_000, maxTransitions: 250_000 })

type Limit = Extract<AssertionResult, { status: 'incomplete' }>['reason']
class AnalysisLimit extends Error {
	constructor(readonly reason: Limit) {
		super('Assertion analysis budget exhausted.')
	}
}

function limitsOf(options: AssertionOptions): AssertionLimits {
	const limits = { ...defaults, ...options.analysis }
	for (const key of Object.keys(defaults) as (keyof AssertionLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid assertion analysis limit: ${key}`)
	}
	return limits
}

interface Entry {
	readonly snapshot: Snapshot
	readonly previous: Entry | undefined
	readonly event: string | undefined
}
interface Counters {
	exploredSnapshots: number
	exploredTransitions: number
}
interface Context { readonly snapshot: Snapshot, readonly edge?: TransitionResult }

function selected(model: CompiledModel, snapshot: Snapshot, member: string | undefined): [CompiledModel, Snapshot] {
	if (member === undefined)
		return [model, snapshot]
	if (model.kind !== 'composition')
		throw new Error('Invalid compiled member selector.')
	const child = model.members.get(member)!
	return [child, child.kind === 'fsm' ? Object.freeze({ [child.id]: snapshot[member]! }) : snapshot[member] as Snapshot]
}

function sameState(a: string | Snapshot, b: string | Snapshot, budget: EngineBudget): boolean {
	if (typeof a === 'string' || typeof b === 'string') {
		budget.consume()
		return a === b
	}
	return snapshotKey(a, budget) === snapshotKey(b, budget)
}

/** Snapshot atoms observe the source in when, the target in a transition assertion. */
function test(model: CompiledModel, p: TransitionPredicate, ctx: Context, budget: EngineBudget, depth = 0): boolean {
	budget.checkDepth(depth)
	budget.consume()
	const child = (p: TransitionPredicate) => test(model, p, ctx, budget, depth + 1)
	switch (p.kind) {
		case 'not': return !child(p.of)
		case 'all': return p.of.every(child)
		case 'any': return p.of.some(child)
		case 'implies': return !child(p.if) || child(p.then)
		case 'signal': {
			let count = 0
			for (const signal of ctx.edge!.signals) {
				budget.consume()
				if (signal === p.signal)
					count++
			}
			return p.count === undefined ? count > 0 : count === p.count
		}
		case 'unchanged': {
			const { source, target } = ctx.edge!.transition
			return sameState(p.member === undefined ? source : source[p.member]!, p.member === undefined ? target : target[p.member]!, budget)
		}
		default: {
			const [observed, snapshot] = selected(model, ctx.snapshot, p.member)
			switch (p.kind) {
				case 'state': return snapshot[observed.id] === p.is
				case 'final': return isFinalSnapshot(observed, snapshot, budget)
				case 'enabled': return enabledEvents(observed, snapshot, budget)
					.includes(p.event)
				case 'deadEnd': return !isFinalSnapshot(observed, snapshot, budget) && enabledEvents(observed, snapshot, budget).length === 0
			}
		}
	}
}

interface AnalysisScope {
	readonly alphabet?: ReadonlySet<string>
	readonly observed?: ReadonlySet<string>
}

/**
 * Only an ungated composition has the exact product decomposition. Keep
 * every referenced member's group and every observed event's routing group.
 * Root-wide deadEnd depends on all groups. Whole-snapshot unchanged and
 * signal observations depend on the active event group, not on omitted
 * coordinates (which cannot change during that macrostep).
 */
function analysisScopes(verified: VerifiedModel, assertion: Assertion, budget: EngineBudget): readonly AnalysisScope[] {
	const { model } = verified
	if (model.kind !== 'composition' || model.finalMembers)
		return [{}]
	const wildcard = assertion.kind === 'transition' && assertion.event === undefined
	// For small models, a single explicit traversal is cheaper than repeated
	// projections of the same graph. This is only a private work heuristic.
	if (wildcard && verified.reachable.count() <= 256n)
		return [{}]
	const members = new Set<string>()
	const events = new Set<string>()
	let all = false
	function visit(p: TransitionPredicate, depth: number) {
		budget.checkDepth(depth)
		budget.consume()
		switch (p.kind) {
			case 'all':
			case 'any':
				p.of.forEach(child => visit(child, depth + 1))
				return
			case 'not':
				visit(p.of, depth + 1)
				return
			case 'implies':
				visit(p.if, depth + 1)
				visit(p.then, depth + 1)
				return
			case 'signal':
				return
		}
		if (p.member !== undefined)
			members.add(p.member)
		else if (p.kind === 'enabled')
			events.add(p.event)
		else if (p.kind === 'deadEnd')
			all = true
	}
	if (assertion.kind === 'transition' && assertion.event !== undefined)
		events.add(assertion.event)
	if (assertion.kind !== 'reachability' && assertion.when)
		visit(assertion.when, 0)
	visit(assertion.assert, 0)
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
	| { readonly status: 'pass', readonly applicability?: 'matched' | 'none', readonly witness?: AssertionWitness }
	| { readonly status: 'fail', readonly witness?: AssertionWitness }
)

function analyzeScope(verified: VerifiedModel, assertion: Assertion, scope: AnalysisScope, limits: AssertionLimits, budget: EngineBudget, counters: Counters): Verdict {
	budget.consume()
	const { model, initial } = verified
	const queue: Entry[] = []
	const seen = new Set<string>()
	let matched = false
	function discover(snapshot: Snapshot, previous: Entry | undefined, event: string | undefined): Verdict | undefined {
		const key = snapshotKey(snapshot, budget)
		if (seen.has(key))
			return
		if (counters.exploredSnapshots >= limits.maxSnapshots)
			throw new AnalysisLimit('snapshots')
		counters.exploredSnapshots++
		const entry: Entry = { snapshot, previous, event }
		seen.add(key)
		queue.push(entry)
		const ctx = { snapshot }
		if (assertion.kind === 'reachability') {
			if (test(model, assertion.assert, ctx, budget))
				return { status: 'pass', witness: Object.freeze({ events: witness(entry, budget), snapshot }) }
		}
		else if (assertion.kind === 'invariant' && (!assertion.when || test(model, assertion.when, ctx, budget))) {
			matched = true
			if (!test(model, assertion.assert, ctx, budget))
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
		const applies = assertion.kind === 'transition' && (!assertion.when || test(model, assertion.when, { snapshot: entry.snapshot }, budget))
		for (const name of reachable.enabled) {
			budget.consume()
			if (scope.alphabet && !scope.alphabet.has(name))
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
				if (!test(model, assertion.assert, { snapshot: edge.transition.target, edge }, budget))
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

function analyze(verified: VerifiedModel, assertion: Assertion, limits: AssertionLimits, budget: EngineBudget, counters: Counters): Verdict {
	const scopes = analysisScopes(verified, assertion, budget)
	if (scopes.length === 1)
		return analyzeScope(verified, assertion, scopes[0]!, limits, budget, counters)
	let failure: Extract<Verdict, { status: 'fail' }> | undefined
	let matched = false
	for (const scope of scopes) {
		const verdict = analyzeScope(verified, assertion, scope, limits, budget, counters)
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
 */
export function verifyAssertions(definition: ValidDefinition, options: AssertionOptions = {}): AssertionReport {
	const models = getAssertionModels(definition)
	const limits = limitsOf(options)
	// All verified declarations were compiled with the same depth limit.
	const budget = new EngineBudget(limits.maxWork, models[0]?.limits.maxDepth ?? 128)
	const counters: Counters = { exploredSnapshots: 0, exploredTransitions: 0 }
	const results: AssertionResult[] = []
	let exhausted: Limit | undefined
	for (const verified of models) {
		const assertions = verified.model.assertions!
		for (const key of Object.keys(assertions)
			.sort()) {
			const assertion = assertions[key]!
			const identity = { path: Object.freeze([...verified.model.path, 'assertions', key]), kind: assertion.kind }
			let result: AssertionResult
			if (exhausted) {
				result = { ...identity, status: 'incomplete', reason: exhausted }
			}
			else {
				try {
					result = { ...identity, ...analyze(verified, assertion, limits, budget, counters) }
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
