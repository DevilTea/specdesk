import type { Config } from './config'
import type { BudgetLimit } from './model-budget'
import type { DeepReadonly, ValidDefinition, VerifiedModel } from './model-definition'
import type { Snapshot } from './model-engine'
import type { Observables } from './model-predicates'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { getVerifiedModel } from './model-definition'
import { evaluateTransition, snapshotKey } from './model-engine'
import { partition } from './model-factorization'
import { readObservables } from './model-predicates'

export interface TestPlanLimits {
	readonly maxWork: number
	readonly maxSnapshots: number
	readonly maxTransitions: number
	readonly maxCases: number
}
/**
 * `global` covers every reachable root edge, `groups` every edge of each
 * independent group (plus selected pairs), and `effects` one shortest case per
 * distinct event effect: the public event with the before/after state of each
 * direct member that receives the event or whose state differs between the
 * macrostep's source and target snapshots (the root state for an FSM).
 */
export type TestPlanCoverage
	= | { readonly kind: 'global' }
		| { readonly kind: 'groups', readonly pairs?: readonly (readonly [string, string])[] }
		| { readonly kind: 'effects' }
export interface TestPlanOptions {
	readonly coverage?: TestPlanCoverage
	readonly includeDisabled?: boolean
	readonly compact?: boolean
	readonly analysis?: Partial<TestPlanLimits>
}
export interface TestPlanObservation {
	readonly snapshot: Snapshot
	readonly enabled: readonly string[]
	readonly observables: Observables
}
export interface TestPlanStep extends TestPlanObservation {
	readonly event: string
	readonly source: Snapshot
	readonly accepted: boolean
	readonly signals: readonly string[]
}
export interface TestPlanCase {
	readonly events: readonly string[]
	/** Terminal negative probe, never part of a legal event path. */
	readonly disabled?: string
	readonly steps: readonly TestPlanStep[]
}
export interface TestPlanDenominators {
	/** Exact decimal integers; null means not established within the budget. */
	readonly states: string | null
	readonly transitions: string | null
	readonly disabled: string | null
}
export interface TestPlanCounts {
	readonly states: number
	readonly transitions: number
	readonly disabled: number
	readonly cases: number
}
export interface TestPlanScope {
	readonly kind: 'global' | 'group' | 'pair'
	readonly members: readonly string[] | null
	readonly events: readonly string[]
	readonly status: 'complete' | 'incomplete' | 'not-started'
	readonly denominators: TestPlanDenominators
	readonly planned: TestPlanCounts
	readonly cases: readonly TestPlanCase[]
}
export interface TestPlanStatistics {
	readonly work: number
	readonly exploredSnapshots: number
	readonly exploredTransitions: number
	/** Before optional prefix compaction. */
	readonly generatedCases: number
}
export type TestPlanLimit = BudgetLimit | 'snapshots' | 'transitions' | 'cases'
export interface TestPlan {
	readonly formatVersion: 2
	/** Exact immutable model data. External evidence must also pin its source revision. */
	readonly config: DeepReadonly<Config>
	readonly status: 'complete' | 'incomplete'
	readonly reason?: TestPlanLimit
	readonly coverage: TestPlanCoverage
	readonly limits: TestPlanLimits
	readonly includeDisabled: boolean
	readonly compact: boolean
	readonly initial: TestPlanObservation
	readonly denominators: TestPlanDenominators
	/** Unique GLOBAL representative obligations in the generated cases, not executed evidence. */
	readonly planned: TestPlanCounts
	readonly scopes: readonly TestPlanScope[]
	readonly statistics: TestPlanStatistics
}

const planOrigins = new WeakMap<ValidDefinition, WeakSet<TestPlan>>()

/** In-process provenance only; serialized plans must be regenerated. */
export function assertTestPlanOrigin(plan: TestPlan, definition: ValidDefinition) {
	if (!planOrigins.get(definition)
		?.has(plan)) {
		throw new TypeError('Expected a test plan generated for the supplied definition.')
	}
}

const defaults: TestPlanLimits = Object.freeze({ maxWork: 10_000_000, maxSnapshots: 50_000, maxTransitions: 250_000, maxCases: 250_001 })
const emptySignals: readonly string[] = Object.freeze([])
class PlanLimit extends Error {
	constructor(readonly reason: TestPlanLimit) {
		super('Test plan generation budget exhausted.')
	}
}
function limitsOf(options: TestPlanOptions): TestPlanLimits {
	const limits = { ...defaults, ...options.analysis }
	for (const key of Object.keys(defaults) as (keyof TestPlanLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid test plan analysis limit: ${key}`)
	}
	return Object.freeze(limits)
}
interface Scope {
	kind: TestPlanScope['kind']
	members: readonly string[] | null
	events: readonly string[]
}
function scopesOf(v: VerifiedModel, coverage: TestPlanCoverage, budget: EngineBudget): Scope[] {
	budget.consume(1 + v.model.eventNames.size)
	const global: Scope = { kind: 'global', members: null, events: Object.freeze([...v.model.eventNames].sort()) }
	if (coverage.kind !== 'groups')
		return [global]
	const groups = v.model.kind === 'composition' ? partition(v.model, budget) : undefined
	const pairs = coverage.pairs ?? []
	if (!groups) {
		if (pairs.length)
			throw new RangeError('Pair coverage requires distinct independent groups.')
		return [global]
	}
	const scopes: Scope[] = groups.map(g => ({
		kind: 'group',
		members: Object.freeze([...g.members].sort()),
		events: Object.freeze([...g.events].sort()),
	}))
	const owner = new Map<string, number>()
	for (const [i, scope] of scopes.entries()) {
		for (const m of scope.members!) {
			budget.consume()
			owner.set(m, i)
		}
	}
	const seen = new Set<string>()
	const selected: [number, number][] = []
	for (const pair of pairs) {
		budget.consume()
		const a = owner.get(pair[0])
		const b = owner.get(pair[1])
		if (a === undefined || b === undefined || a === b)
			throw new RangeError('Pair coverage requires distinct independent groups.')
		const [i, j] = a < b ? [a, b] : [b, a]
		const key = JSON.stringify([i, j])
		if (seen.has(key))
			throw new RangeError('Duplicate coverage pair.')
		seen.add(key)
		selected.push([i, j])
	}
	selected.sort((a, b) => a[0] - b[0] || a[1] - b[1])
	for (const [i, j] of selected) {
		const a = scopes[i]!
		const b = scopes[j]!
		budget.consume(1 + a.members!.length + b.members!.length + a.events.length + b.events.length)
		scopes.push({ kind: 'pair', members: Object.freeze([...a.members!, ...b.members!].sort()), events: Object.freeze([...a.events, ...b.events].sort()) })
	}
	return scopes
}
interface MutableCounts {
	states: Set<string>
	transitions: Set<string>
	disabled: Set<string>
	cases: number
}
function newCounts(): MutableCounts {
	return { states: new Set(), transitions: new Set(), disabled: new Set(), cases: 0 }
}
function counts(c: MutableCounts): TestPlanCounts {
	return Object.freeze({ states: c.states.size, transitions: c.transitions.size, disabled: c.disabled.size, cases: c.cases })
}
function denominator(states: bigint | null, transitions: bigint | null, events: number): TestPlanDenominators {
	return Object.freeze({
		states: states?.toString() ?? null,
		transitions: transitions?.toString() ?? null,
		disabled: states === null || transitions === null ? null : (states * BigInt(events) - transitions).toString(),
	})
}
interface Candidate {
	value: TestPlanCase
	retained: boolean
	/** Effects coverage: snapshot keys from the initial snapshot to each step target. */
	keys?: readonly string[]
	/** Effects coverage: the entry this legal case discovered, when its edge is that entry's BFS tree edge. */
	node?: Entry
}
interface Entry {
	snapshot: Snapshot
	key: string
	previous: Entry | undefined
	step: TestPlanStep | undefined
	/** The case ending at this entry; effects exploration entries are not cases. */
	candidate: Candidate | undefined
	/** Effects compaction: this entry's tree path is a prefix of some case path. */
	covered?: boolean
}
interface WorkScope {
	scope: Scope
	status: TestPlanScope['status']
	candidates: Candidate[]
	counts: MutableCounts
	discovered: number
	evaluated: number
}
interface Counters {
	exploredSnapshots: number
	exploredTransitions: number
	generatedCases: number
}
function makeCase(entry: Entry | undefined, step: TestPlanStep | undefined, budget: EngineBudget): TestPlanCase {
	const steps: TestPlanStep[] = step === undefined ? [] : [step]
	for (let e = entry; e?.step; e = e.previous) {
		budget.consume()
		steps.push(e.step)
	}
	steps.reverse()
	budget.consume(1 + steps.length)
	const events = steps.filter(s => s.accepted)
		.map(s => s.event)
	return Object.freeze({
		events: Object.freeze(events),
		...(step && !step.accepted ? { disabled: step.event } : {}),
		steps: Object.freeze(steps),
	})
}

/** Direct members (root state keys for an FSM) that receive a public event. */
function receivers(v: VerifiedModel, event: string): readonly string[] {
	return v.model.kind === 'composition' ? v.model.events.get(event)!.map(d => d.member) : [v.model.id]
}
function effectKey(v: VerifiedModel, event: string, source: Snapshot, target: Snapshot | undefined, budget: EngineBudget): string {
	// A member is an FSM state or a nested composition snapshot; its shape never changes.
	const state = (value: string | Snapshot) => typeof value === 'string' ? value : snapshotKey(value, budget)
	const members = new Set(receivers(v, event))
	if (target) {
		for (const member of Object.keys(source)) {
			budget.consume()
			if (state(source[member]!) !== state(target[member]!))
				members.add(member)
		}
	}
	budget.consume(members.size)
	// Member order is fixed per event; a disabled effect has no target states.
	return JSON.stringify([event, [...members].map(member => [member, state(source[member]!), target ? state(target[member]!) : null])])
}
/**
 * Effects case paths are BFS-tree paths of their source entry plus one event,
 * so a legal case is a strict prefix of another case (a probe's legal prefix
 * included) exactly when its edge is the tree edge of an entry on another
 * case's source path. Marking source paths is linear and charged as emitted.
 */
function coverPath(entry: Entry | undefined, budget: EngineBudget) {
	for (let e = entry; e && !e.covered; e = e.previous) {
		budget.consume()
		e.covered = true
	}
}
function compactEffects(candidates: readonly Candidate[]) {
	for (const candidate of candidates) {
		if (candidate.node?.covered)
			candidate.retained = false
	}
}
/**
 * Effects cases do not emit their prefixes, so planned obligations are counted
 * over every step of the retained cases, matching the meaning for other kinds.
 * Compacted cases are prefixes of retained ones and add nothing.
 */
function countEffects(w: WorkScope, total: MutableCounts) {
	const add = (kind: keyof Omit<MutableCounts, 'cases'>, key: string) => {
		w.counts[kind].add(key)
		total[kind].add(key)
	}
	for (const { value, keys } of w.candidates) {
		add('states', keys![0]!)
		value.steps.forEach((step, i) => {
			add(step.accepted ? 'transitions' : 'disabled', JSON.stringify([keys![i], step.event]))
			add('states', keys![i + 1]!)
		})
	}
}

function analyze(v: VerifiedModel, w: WorkScope, initial: TestPlanObservation, includeDisabled: boolean, compact: boolean, effects: boolean, limits: TestPlanLimits, budget: EngineBudget, counters: Counters, total: MutableCounts) {
	w.status = 'incomplete'
	const seenEffects = new Set<string>()
	const alphabet = new Set(w.scope.events)
	const entries = new Map<string, Entry>()
	const queue: Entry[] = []
	function discover(snapshot: Snapshot, key: string, candidate: Candidate | undefined, previous?: Entry, step?: TestPlanStep) {
		if (entries.has(key))
			return
		if (counters.exploredSnapshots >= limits.maxSnapshots)
			throw new PlanLimit('snapshots')
		counters.exploredSnapshots++
		w.discovered++
		const entry = { snapshot, key, candidate, previous, step }
		entries.set(key, entry)
		queue.push(entry)
	}
	function emit(entry: Entry | undefined, targetKey: string, step?: TestPlanStep): Candidate {
		if (counters.generatedCases >= limits.maxCases)
			throw new PlanLimit('cases')
		const value = makeCase(entry, step, budget)
		const candidate: Candidate = { value, retained: true }
		if (effects) {
			// Collect step keys before publishing the candidate, so a budget stop never leaves it partial.
			const keys = [targetKey]
			for (let e = entry; e; e = e.previous) {
				budget.consume()
				keys.push(e.key)
			}
			candidate.keys = Object.freeze(keys.reverse())
		}
		w.candidates.push(candidate)
		counters.generatedCases++
		if (effects) {
			if (compact)
				coverPath(entry, budget)
			return candidate
		}
		w.counts.states.add(targetKey)
		total.states.add(targetKey)
		if (step) {
			const edge = JSON.stringify([entry!.key, step.event])
			if (step.accepted) {
				w.counts.transitions.add(edge)
				total.transitions.add(edge)
			}
			else {
				w.counts.disabled.add(edge)
				total.disabled.add(edge)
			}
			if (compact)
				entry!.candidate!.retained = false
		}
		return candidate
	}
	budget.consume(1 + alphabet.size)
	const initialKey = snapshotKey(initial.snapshot, budget)
	if (counters.exploredSnapshots >= limits.maxSnapshots)
		throw new PlanLimit('snapshots')
	discover(initial.snapshot, initialKey, effects ? undefined : emit(undefined, initialKey))
	for (const entry of queue) {
		budget.consume()
		const reachable = v.reachable.lookup(entry.snapshot, budget)
		if (!reachable)
			throw new Error('Expected verified reachable snapshot.')
		for (const event of reachable.enabled) {
			budget.consume()
			if (!alphabet.has(event))
				continue
			if (counters.exploredTransitions >= limits.maxTransitions)
				throw new PlanLimit('transitions')
			const outcome = evaluateTransition(v.model, entry.snapshot, event, budget.macrostep(v.maxMacrostepWork))
			if (outcome.status === 'incomplete')
				throw new PlanLimit(outcome.limit)
			if (outcome.status !== 'success')
				throw new Error('Previously verified edge failed.')
			counters.exploredTransitions++
			w.evaluated++
			const { transition, signals } = outcome.result
			const next = v.reachable.lookup(transition.target, budget)
			if (!next)
				throw new Error('Expected verified target snapshot.')
			const step: TestPlanStep = Object.freeze({ event, source: transition.source, accepted: true, snapshot: transition.target, enabled: next.enabled, observables: readObservables(v.model, transition.target, budget), signals })
			const key = snapshotKey(step.snapshot, budget)
			if (!effects) {
				discover(step.snapshot, key, emit(entry, key, step), entry, step)
				continue
			}
			const effect = effectKey(v, event, step.source, step.snapshot, budget)
			const candidate = seenEffects.has(effect) ? undefined : emit(entry, key, step)
			seenEffects.add(effect)
			discover(step.snapshot, key, undefined, entry, step)
			const node = entries.get(key)!
			if (candidate && node.previous === entry && node.step === step)
				candidate.node = node
		}
		if (includeDisabled) {
			for (const event of w.scope.events) {
				budget.consume(1 + reachable.enabled.length)
				if (reachable.enabled.includes(event))
					continue
				if (effects) {
					const effect = effectKey(v, event, entry.snapshot, undefined, budget)
					if (seenEffects.has(effect))
						continue
					seenEffects.add(effect)
				}
				const step: TestPlanStep = Object.freeze({ event, source: entry.snapshot, accepted: false, snapshot: entry.snapshot, enabled: reachable.enabled, observables: readObservables(v.model, entry.snapshot, budget), signals: emptySignals })
				emit(entry, entry.key, step)
			}
		}
	}
	w.status = 'complete'
}

/** Generate deterministic root-graph test material. Never executes an external application. */
export function generateTestPlan(definition: ValidDefinition, options: TestPlanOptions = {}): TestPlan {
	const v = getVerifiedModel(definition)
	const limits = limitsOf(options)
	const requested = options.coverage ?? { kind: 'global' }
	const includeDisabled = options.includeDisabled ?? false
	const compact = options.compact ?? false
	if (typeof includeDisabled !== 'boolean' || typeof compact !== 'boolean')
		throw new TypeError('Expected boolean test plan flags.')
	if (requested.kind !== 'global' && requested.kind !== 'groups' && requested.kind !== 'effects')
		throw new TypeError('Unknown test plan coverage kind.')
	let coverage: TestPlanCoverage = Object.freeze({ kind: requested.kind })
	if (requested.kind === 'groups' && requested.pairs !== undefined) {
		if (!Array.isArray(requested.pairs))
			throw new TypeError('Expected coverage pairs array.')
		const pairs: (readonly [string, string])[] = []
		for (const pair of requested.pairs) {
			if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string')
				throw new TypeError('Expected a pair of direct member keys.')
			pairs.push(Object.freeze([pair[0], pair[1]]))
		}
		coverage = Object.freeze({ kind: 'groups', pairs: Object.freeze(pairs) })
	}
	const budget = new EngineBudget(limits.maxWork, v.limits.maxDepth)
	const counters: Counters = { exploredSnapshots: 0, exploredTransitions: 0, generatedCases: 0 }
	const total = newCounts()
	// Initial observation is already verified, independent of analysis caps.
	const initialEntry = v.reachable.lookup(v.initial, new EngineBudget(v.limits.maxWork, v.limits.maxDepth))!
	const initial = Object.freeze({ snapshot: v.initial, enabled: initialEntry.enabled, observables: v.initialObservables })
	let work: WorkScope[] = []
	let reason: TestPlanLimit | undefined
	try {
		work = scopesOf(v, coverage, budget)
			.map(scope => ({ scope, status: 'not-started', candidates: [], counts: newCounts(), discovered: 0, evaluated: 0 }))
		for (const w of work)
			analyze(v, w, initial, includeDisabled, compact, coverage.kind === 'effects', limits, budget, counters, total)
	}
	catch (error) {
		if (!(error instanceof PlanLimit) && !(error instanceof EngineBudgetExceeded))
			throw error
		reason = error instanceof PlanLimit ? error.reason : error.limit
	}
	// Effects compaction and counting also apply to partial plans, so their obligations stay replayable.
	const effectScope = coverage.kind === 'effects' ? work[0] : undefined
	if (effectScope) {
		if (compact)
			compactEffects(effectScope.candidates)
		countEffects(effectScope, total)
	}
	const rootStates = v.reachable.count()
	let rootEdges: bigint | null = null
	const groups = work.filter(w => w.scope.kind === 'group')
	if (work[0]?.scope.kind === 'global' && work[0].status === 'complete') {
		rootEdges = BigInt(work[0].evaluated)
	}
	else if (groups.length && groups.every(w => w.status === 'complete')) {
		const product = groups.reduce((n, w) => n * BigInt(w.discovered), 1n)
		if (product !== rootStates)
			throw new Error('Verified partition cardinality mismatch.')
		rootEdges = groups.reduce((n, w) => n + BigInt(w.evaluated) * (product / BigInt(w.discovered)), 0n)
	}
	const scopes: TestPlanScope[] = work.map((w) => {
		const cases = Object.freeze(w.candidates.filter(c => c.retained)
			.map(c => c.value))
		w.counts.cases = cases.length
		total.cases += cases.length
		return Object.freeze({
			...w.scope,
			status: w.status,
			denominators: denominator(w.scope.kind === 'global' ? rootStates : w.status === 'complete' ? BigInt(w.discovered) : null, w.status === 'complete' ? BigInt(w.evaluated) : null, w.scope.events.length),
			planned: counts(w.counts),
			cases,
		})
	})
	const plan: TestPlan = Object.freeze({
		formatVersion: 2,
		config: definition.data,
		coverage,
		limits,
		includeDisabled,
		compact,
		initial,
		status: reason === undefined ? 'complete' : 'incomplete',
		...(reason === undefined ? {} : { reason }),
		denominators: denominator(rootStates, rootEdges, v.model.eventNames.size),
		planned: counts(total),
		scopes: Object.freeze(scopes),
		statistics: Object.freeze({ work: budget.used, ...counters }),
	})
	let origins = planOrigins.get(definition)
	if (!origins) {
		origins = new WeakSet()
		planOrigins.set(definition, origins)
	}
	origins.add(plan)
	return plan
}
