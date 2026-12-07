import type { LifecycleAssertion } from './config'
import type { LifecycleAssertionReport, LifecycleAssertionResult } from './model-assertions'
import type { BudgetLimit } from './model-budget'
import type { ValidLifecycleDefinition, VerifiedModel } from './model-definition'
import type { LifecycleSnapshot } from './model-engine'
import type { Observables } from './model-predicates'
import type { TestPlan, TestPlanObservation, TestPlanStep } from './model-test-plan'
import { verifyLifecycleAssertions } from './model-assertions'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { getAssertionModels, getVerifiedModel } from './model-definition'
import { evaluateTransition, snapshotKey } from './model-engine'
import { compareWitness, partition } from './model-factorization'
import { predicateDependencies, readObservables } from './model-predicates'
import { assertTestPlanOrigin } from './model-test-plan'

export interface LifecycleDiffLimits {
	readonly maxWork: number
	readonly maxSnapshots: number
	readonly maxTransitions: number
}
export interface LifecycleDiffOptions {
	readonly analysis?: Partial<LifecycleDiffLimits>
}
export type BehaviorProjection = 'full' | 'observables'
/**
 * `exact` 要求快照結構完全相同。`project` 接受快照結構包含 before 結構的
 * after 版本（例如新增了成員），把 after 快照投影到 before 的結構上，並隱藏
 * before 的根沒有宣告的公開事件、signal 和 observable。
 */
export type BehaviorAlignment = 'exact' | 'project'
export interface BehaviorDiffOptions extends LifecycleDiffOptions {
	readonly projection?: BehaviorProjection
	readonly alignment?: BehaviorAlignment
}
export interface TestPlanImpactOptions extends LifecycleDiffOptions { readonly alignment?: BehaviorAlignment }
export interface LifecycleDiffStatistics {
	readonly work: number
	readonly exploredSnapshots: number
	readonly exploredTransitions: number
}
export type LifecycleDiffLimit = BudgetLimit | 'snapshots' | 'transitions'
export type AlignmentFailure = 'root-id' | 'root-kind' | 'snapshot-shape' | 'observable-interface'
export interface BehaviorObservation extends TestPlanObservation {
	readonly final: boolean
	readonly deadEnd: boolean
}
export type BehaviorField = 'snapshot' | 'observables' | 'enabled' | 'final' | 'deadEnd' | 'signals'
export interface BehaviorWitness {
	readonly events: readonly string[]
	readonly before: BehaviorObservation
	readonly after: BehaviorObservation
	readonly fields: readonly BehaviorField[]
	/** 最後一個共同的合法 macrostep 送出的公開 signal；初始時沒有這個欄位。 */
	readonly signals?: { readonly before: readonly string[], readonly after: readonly string[] }
}
export interface NameDelta {
	readonly added: readonly string[]
	readonly removed: readonly string[]
}
export interface InterfaceDelta {
	readonly events: NameDelta
	readonly signals: NameDelta
	readonly observables: NameDelta
	readonly finalContractChanged: boolean
}
interface BehaviorBase {
	readonly projection: BehaviorProjection
	readonly alignment: BehaviorAlignment
	/** 結構比較沒有完成時是 null。 */
	readonly structuralChanged: boolean | null
	readonly interfaces: InterfaceDelta | null
	readonly statistics: LifecycleDiffStatistics
}
export type BehaviorDiff = BehaviorBase & (
	| { readonly status: 'same' }
	| { readonly status: 'different', readonly witness: BehaviorWitness }
	| { readonly status: 'unaligned', readonly reason: AlignmentFailure }
	| { readonly status: 'incomplete', readonly reason: LifecycleDiffLimit, readonly knownDifference?: BehaviorWitness }
)
export interface LifecycleAssertionDelta {
	readonly path: readonly string[]
	readonly expression: 'added' | 'removed' | 'changed' | 'same'
	readonly outcome: 'added' | 'removed' | 'changed' | 'same' | 'unknown'
	readonly before: LifecycleAssertionResult | null
	readonly after: LifecycleAssertionResult | null
}
export interface LifecycleAssertionDiff {
	readonly status: 'complete' | 'incomplete'
	readonly reason?: LifecycleDiffLimit
	readonly changes: readonly LifecycleAssertionDelta[]
	readonly before: LifecycleAssertionReport | null
	readonly after: LifecycleAssertionReport | null
	readonly statistics: LifecycleDiffStatistics
}
export interface TestCaseImpact {
	readonly scope: number
	readonly case: number
	/** -1 表示初始觀察。 */
	readonly step: number
	readonly reason: 'initial' | 'event-removed' | 'step'
	readonly expected: TestPlanObservation | TestPlanStep
	readonly actual: TestPlanObservation | TestPlanStep | null
}
interface ImpactBase {
	readonly alignment: BehaviorAlignment
	readonly priorPlanStatus: TestPlan['status']
	readonly unchanged: number
	readonly changed: readonly TestCaseImpact[]
	readonly notAnalyzed: number
	readonly statistics: LifecycleDiffStatistics
}
export type TestPlanImpact = ImpactBase & (
	| { readonly status: 'complete' }
	| { readonly status: 'unaligned', readonly reason: AlignmentFailure }
	| { readonly status: 'incomplete', readonly reason: LifecycleDiffLimit }
)

const defaults: LifecycleDiffLimits = Object.freeze({ maxWork: 10_000_000, maxSnapshots: 50_000, maxTransitions: 250_000 })
class DiffBudgetExceeded extends Error {
	constructor(readonly reason: LifecycleDiffLimit) {
		super('Diff analysis budget exhausted.')
	}
}
class Ledger {
	readonly limits: LifecycleDiffLimits
	readonly budget: EngineBudget
	snapshots = 0
	transitions = 0

	constructor(a: VerifiedModel, b: VerifiedModel, options: LifecycleDiffOptions) {
		this.limits = { ...defaults, ...options.analysis }
		for (const key of Object.keys(defaults) as (keyof LifecycleDiffLimits)[]) {
			if (!Number.isSafeInteger(this.limits[key]) || this.limits[key] < 0)
				throw new RangeError(`Invalid diff analysis limit: ${key}`)
		}
		this.budget = new EngineBudget(this.limits.maxWork, Math.max(a.limits.maxDepth, b.limits.maxDepth))
	}

	snapshot() {
		if (this.snapshots >= this.limits.maxSnapshots)
			throw new DiffBudgetExceeded('snapshots')
		this.snapshots++
	}

	transition() {
		if (this.transitions >= this.limits.maxTransitions)
			throw new DiffBudgetExceeded('transitions')
		this.transitions++
	}

	remaining() {
		return { maxWork: this.limits.maxWork - this.budget.used, maxSnapshots: this.limits.maxSnapshots - this.snapshots, maxTransitions: this.limits.maxTransitions - this.transitions }
	}

	charge(report: LifecycleAssertionReport) {
		this.budget.consume(report.statistics.work)
		this.snapshots += report.statistics.exploredSnapshots
		this.transitions += report.statistics.exploredTransitions
	}

	statistics(): LifecycleDiffStatistics {
		return Object.freeze({ work: this.budget.used, exploredSnapshots: this.snapshots, exploredTransitions: this.transitions })
	}
}

function exhausted(error: unknown): LifecycleDiffLimit {
	if (error instanceof DiffBudgetExceeded)
		return error.reason
	if (error instanceof EngineBudgetExceeded)
		return error.limit
	throw error
}

/** Only trusted immutable plain data from genuine definitions/plan output. */
function equalData(a: unknown, b: unknown, budget: EngineBudget): boolean {
	budget.consume()
	// Genuine input data is already depth-validated.
	if (a === b)
		return true
	if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null || Array.isArray(a) !== Array.isArray(b))
		return false
	const keys = Object.keys(a)
	const other = Object.keys(b)
	budget.consume(keys.length + other.length)
	return keys.length === other.length && keys.every(key => Object.hasOwn(b, key) && equalData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], budget))
}

function sameShape(a: string | LifecycleSnapshot, b: string | LifecycleSnapshot, budget: EngineBudget): boolean {
	budget.consume()
	if (typeof a === 'string' || typeof b === 'string')
		return typeof a === typeof b
	const keys = Object.keys(a)
	budget.consume(keys.length + Object.keys(b).length)
	return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameShape(a[k]!, b[k]!, budget))
}

/** Every key of the before shape exists in the after shape with the same leaf/object kind. */
function containsShape(a: string | LifecycleSnapshot, b: string | LifecycleSnapshot, budget: EngineBudget): boolean {
	budget.consume()
	if (typeof a === 'string' || typeof b === 'string')
		return typeof a === typeof b
	const keys = Object.keys(a)
	budget.consume(keys.length)
	return keys.every(k => Object.hasOwn(b, k) && containsShape(a[k]!, b[k]!, budget))
}

function alignment(a: VerifiedModel, b: VerifiedModel, budget: EngineBudget, projection: BehaviorProjection, mode: BehaviorAlignment): AlignmentFailure | undefined {
	budget.consume()
	if (a.model.id !== b.model.id)
		return 'root-id'
	if (a.model.kind !== b.model.kind)
		return 'root-kind'
	if (projection === 'observables') {
		const x = Object.keys(a.model.observables ?? {})
		const y = Object.keys(b.model.observables ?? {})
		budget.consume(x.length + y.length)
		// Projection hides added exports and reports removed ones as differences.
		if (!x.length || (mode === 'exact' && (x.length !== y.length || x.some(k => !Object.hasOwn(b.model.observables ?? {}, k)))))
			return 'observable-interface'
	}
	// Projected observations, including witness snapshots, need the before shape inside the after shape.
	if (mode === 'project' ? !containsShape(a.initial, b.initial, budget) : projection === 'full' && !sameShape(a.initial, b.initial, budget))
		return 'snapshot-shape'
	return undefined
}

function alignmentOf(options: { readonly alignment?: unknown }): BehaviorAlignment {
	const mode = options.alignment ?? 'exact'
	if (mode !== 'exact' && mode !== 'project')
		throw new TypeError('Unknown behavior alignment.')
	return mode
}

/**
 * Maps after-revision observations into the before revision's vocabulary.
 * Identity for exact alignment, so exact comparisons keep their cost.
 */
interface View {
	readonly snapshot: (snapshot: LifecycleSnapshot) => LifecycleSnapshot
	readonly events: (names: readonly string[]) => readonly string[]
	readonly signals: (names: readonly string[]) => readonly string[]
	readonly observables: (observables: Observables) => Observables
}
const identity: View = { snapshot: s => s, events: n => n, signals: n => n, observables: o => o }
function viewOf(a: VerifiedModel, b: VerifiedModel, mode: BehaviorAlignment, budget: EngineBudget): View {
	if (mode === 'exact')
		return identity
	const shape = a.initial
	// Before exports that the after revision removed stay absent and compare as different.
	const exported = Object.keys(a.model.observables ?? {})
		.filter(name => Object.hasOwn(b.model.observables ?? {}, name))
	budget.consume(exported.length)
	// containsShape established that every before leaf is an after leaf.
	const project = (s: string | LifecycleSnapshot, d: string | LifecycleSnapshot): string | LifecycleSnapshot => {
		budget.consume()
		if (typeof s === 'string')
			return d
		return Object.freeze(Object.fromEntries(Object.keys(s)
			.map(k => [k, project(s[k]!, (d as LifecycleSnapshot)[k]!)])))
	}
	const declared = (names: readonly string[], allowed: ReadonlySet<string>) => {
		budget.consume(names.length)
		return Object.freeze(names.filter(name => allowed.has(name)))
	}
	return {
		snapshot: snapshot => project(shape, snapshot) as LifecycleSnapshot,
		events: names => declared(names, a.model.eventNames),
		signals: names => declared(names, a.model.signalNames),
		observables: (observables) => {
			budget.consume(exported.length)
			return Object.freeze(Object.fromEntries(exported.map(name => [name, observables[name]!])))
		},
	}
}
/**
 * Projects an after observation; before observations are already in their own
 * vocabulary. A projected dead end means no before-declared event is available.
 */
function viewed(view: View, o: BehaviorObservation): BehaviorObservation {
	if (view === identity)
		return o
	const enabled = view.events(o.enabled)
	return Object.freeze({ ...o, snapshot: view.snapshot(o.snapshot), enabled, observables: view.observables(o.observables), deadEnd: !o.final && enabled.length === 0 })
}
function sorted(values: Iterable<string>, budget: EngineBudget): readonly string[] {
	const result = [...values]
	budget.consume(result.length)
	return Object.freeze(result.sort((a, b) => {
		budget.consume()
		return a < b ? -1 : a > b ? 1 : 0
	}))
}
function names(a: ReadonlySet<string>, b: ReadonlySet<string>, budget: EngineBudget): NameDelta {
	budget.consume(a.size + b.size)
	return Object.freeze({ added: sorted([...b].filter(key => !a.has(key)), budget), removed: sorted([...a].filter(key => !b.has(key)), budget) })
}
function observe(v: VerifiedModel, snapshot: LifecycleSnapshot, ledger: Ledger): BehaviorObservation {
	const entry = v.reachable.lookup(snapshot, ledger.budget)
	if (!entry)
		throw new Error('Expected verified reachable snapshot.')
	return Object.freeze({ snapshot: entry.snapshot, enabled: entry.enabled, observables: readObservables(v.model, entry.snapshot, ledger.budget), final: entry.final, deadEnd: !entry.final && entry.enabled.length === 0 })
}
function fields(a: BehaviorObservation, b: BehaviorObservation, budget: EngineBudget, projection: BehaviorProjection, signals?: BehaviorWitness['signals']): readonly BehaviorField[] {
	const result: BehaviorField[] = []
	if (projection === 'full' && snapshotKey(a.snapshot, budget) !== snapshotKey(b.snapshot, budget))
		result.push('snapshot')
	if (!equalData(a.observables, b.observables, budget))
		result.push('observables')
	if (!equalData(a.enabled, b.enabled, budget))
		result.push('enabled')
	if (a.final !== b.final)
		result.push('final')
	if (a.deadEnd !== b.deadEnd)
		result.push('deadEnd')
	if (signals && !equalData(signals.before, signals.after, budget))
		result.push('signals')
	return Object.freeze(result)
}

/**
 * Union both partitions by member and public event ownership. A public
 * event moving between two independent groups must merge those groups too.
 * An inseparable or final-gated revision requires full comparison.
 */
function scopes(a: VerifiedModel, b: VerifiedModel, budget: EngineBudget): readonly (ReadonlySet<string> | undefined)[] {
	if (a.model.kind !== 'composition' || b.model.kind !== 'composition')
		return [undefined]
	const x = partition(a.model, budget)
	const y = partition(b.model, budget)
	if (!x || !y)
		return [undefined]
	const groups = [...x, ...y]
	const parents = groups.map((_, i) => i)
	const members = new Map<string, number>()
	const events = new Map<string, number>()
	function root(i: number): number {
		while (parents[i] !== i) {
			budget.consume()
			i = parents[i]!
		}
		return i
	}
	function join(owner: Map<string, number>, key: string, i: number) {
		budget.consume()
		const previous = owner.get(key)
		if (previous === undefined)
			owner.set(key, i)
		else
			parents[root(i)] = root(previous)
	}
	for (const [i, group] of groups.entries()) {
		budget.consume()
		for (const member of group.members)
			join(members, member, i)
		for (const event of group.events)
			join(events, event, i)
	}
	// An exported Boolean may depend on several independent groups. Join
	// the complete dependencies of the same export across both revisions.
	const observableNames = new Set([...Object.keys(a.model.observables ?? {}), ...Object.keys(b.model.observables ?? {})])
	for (const name of observableNames) {
		budget.consume()
		const owners: number[] = []
		for (const v of [a, b]) {
			const p = v.model.observables
			if (!p || !Object.hasOwn(p, name))
				continue
			const deps = predicateDependencies(v.model, [p[name]!], budget)
			if (deps.all)
				return [undefined]
			for (const m of deps.members) {
				budget.consume()
				owners.push(members.get(m)!)
			}
			for (const e of deps.events) {
				budget.consume()
				owners.push(events.get(e)!)
			}
		}
		for (const i of owners) {
			budget.consume()
			parents[root(i)] = root(owners[0]!)
		}
	}
	const alphabets = new Map<number, Set<string>>()
	for (const [i, group] of groups.entries()) {
		budget.consume()
		const r = root(i)
		let alphabet = alphabets.get(r)
		if (!alphabet) {
			alphabet = new Set()
			alphabets.set(r, alphabet)
		}
		for (const event of group.events) {
			budget.consume()
			alphabet.add(event)
		}
	}
	return alphabets.size === 1 ? [undefined] : [...alphabets.values()]
}
function edge(v: VerifiedModel, source: LifecycleSnapshot, event: string, budget: EngineBudget) {
	const result = evaluateTransition(v.model, source, event, budget.macrostep(v.maxMacrostepWork))
	if (result.status === 'incomplete')
		throw new DiffBudgetExceeded(result.limit)
	if (result.status !== 'success')
		throw new Error('Previously verified edge failed.')
	return result.result
}
interface Entry {
	before: BehaviorObservation
	after: BehaviorObservation
	previous: Entry | undefined
	event: string | undefined
}
function path(entry: Entry, event: string, budget: EngineBudget): readonly string[] {
	const result = [event]
	for (let e = entry; e.previous; e = e.previous) {
		budget.consume()
		result.push(e.event!)
	}
	return Object.freeze(result.reverse())
}
function compareScope(a: VerifiedModel, b: VerifiedModel, initialA: BehaviorObservation, initialB: BehaviorObservation, alphabet: ReadonlySet<string> | undefined, ledger: Ledger, projection: BehaviorProjection, view: View): BehaviorWitness | undefined {
	const budget = ledger.budget
	const queue: Entry[] = []
	const seen = new Set<string>()
	function discover(before: BehaviorObservation, after: BehaviorObservation, previous?: Entry, event?: string) {
		const first = snapshotKey(before.snapshot, budget)
		// Without a function from before to after snapshots, track both.
		const key = projection === 'full' && view === identity ? first : JSON.stringify([first, snapshotKey(after.snapshot, budget)])
		if (!seen.has(key)) {
			ledger.snapshot()
			seen.add(key)
			queue.push({ before, after, previous, event })
		}
	}
	discover(initialA, initialB)
	for (const e of queue) {
		budget.consume()
		for (const event of e.before.enabled) {
			budget.consume()
			if (alphabet && !alphabet.has(event))
				continue
			ledger.transition()
			const x = edge(a, e.before.snapshot, event, budget)
			const y = edge(b, e.after.snapshot, event, budget)
			const before = observe(a, x.transition.target, ledger)
			const after = observe(b, y.transition.target, ledger)
			const signals = Object.freeze({ before: x.signals, after: view.signals(y.signals) })
			const shown = viewed(view, after)
			const changed = fields(before, shown, budget, projection, signals)
			if (changed.length)
				return Object.freeze({ events: path(e, event, budget), before, after: shown, fields: changed, signals })
			discover(before, after, e, event)
		}
	}
	return undefined
}

/**
 * Exact equality of aligned committed root observations, not every API or
 * implementation behavior. A different result contains the shortest witness.
 */
export function compareLifecycleBehavior(before: ValidLifecycleDefinition, after: ValidLifecycleDefinition, options: BehaviorDiffOptions = {}): BehaviorDiff {
	const a = getVerifiedModel(before)
	const b = getVerifiedModel(after)
	const ledger = new Ledger(a, b, options)
	const budget = ledger.budget
	const projection = options.projection ?? 'full'
	if (projection !== 'full' && projection !== 'observables')
		throw new TypeError('Unknown behavior projection.')
	const mode = alignmentOf(options)
	let structuralChanged: boolean | null = null
	let interfaces: InterfaceDelta | null = null
	let best: BehaviorWitness | undefined
	const base = () => ({ projection, alignment: mode, structuralChanged, interfaces, statistics: ledger.statistics() })
	try {
		structuralChanged = !equalData(before.data, after.data, budget)
		interfaces = Object.freeze({ events: names(a.model.eventNames, b.model.eventNames, budget), signals: names(a.model.signalNames, b.model.signalNames, budget), observables: names(new Set(Object.keys(a.model.observables ?? {})), new Set(Object.keys(b.model.observables ?? {})), budget), finalContractChanged: a.model.hasFinal !== b.model.hasFinal })
		const failure = alignment(a, b, budget, projection, mode)
		if (failure)
			return Object.freeze({ ...base(), status: 'unaligned', reason: failure })
		const view = viewOf(a, b, mode, budget)
		const initialA = observe(a, a.initial, ledger)
		const initialB = observe(b, b.initial, ledger)
		const shownB = viewed(view, initialB)
		const changed = fields(initialA, shownB, budget, projection)
		if (changed.length) {
			ledger.snapshot()
			return Object.freeze({ ...base(), status: 'different', witness: Object.freeze({ events: Object.freeze([]), before: initialA, after: shownB, fields: changed }) })
		}
		// Projected comparison explores the before alphabet over full pair states.
		for (const alphabet of projection === 'full' && mode === 'exact' ? scopes(a, b, budget) : [undefined]) {
			const result = compareScope(a, b, initialA, initialB, alphabet, ledger, projection, view)
			if (result) {
				if (best)
					budget.consume(1 + Math.min(result.events.length, best.events.length))
				if (!best || compareWitness(result.events, best.events) < 0)
					best = result
			}
		}
		return Object.freeze(best ? { ...base(), status: 'different', witness: best } : { ...base(), status: 'same' })
	}
	catch (error) {
		return Object.freeze({ ...base(), status: 'incomplete', reason: exhausted(error), ...(best ? { knownDifference: best } : {}) })
	}
}

interface AssertionEntry {
	path: readonly string[]
	expression: LifecycleAssertion
}
function expressions(d: ValidLifecycleDefinition, budget: EngineBudget): Map<string, AssertionEntry> {
	const result = new Map<string, AssertionEntry>()
	for (const v of getAssertionModels(d)) {
		budget.consume()
		for (const [key, expression] of Object.entries(v.model.assertions!)) {
			budget.consume(1 + v.model.path.length)
			const path = Object.freeze([...v.model.path, 'assertions', key])
			result.set(JSON.stringify(path), { path, expression })
		}
	}
	return result
}
function assertionReason(report: LifecycleAssertionReport): LifecycleDiffLimit | undefined {
	for (const r of report.results) {
		if (r.status === 'incomplete')
			return r.reason
	}
	return undefined
}
/**
 * Match lexical declaration paths; compare expression and outcome separately.
 * Both verification passes share the remaining analysis ledger.
 */
export function compareLifecycleAssertions(before: ValidLifecycleDefinition, after: ValidLifecycleDefinition, options: LifecycleDiffOptions = {}): LifecycleAssertionDiff {
	const ledger = new Ledger(getVerifiedModel(before), getVerifiedModel(after), options)
	const budget = ledger.budget
	let oldReport: LifecycleAssertionReport | null = null
	let newReport: LifecycleAssertionReport | null = null
	let reason: LifecycleDiffLimit | undefined
	const changes: LifecycleAssertionDelta[] = []
	try {
		const a = expressions(before, budget)
		const b = expressions(after, budget)
		oldReport = verifyLifecycleAssertions(before, { analysis: ledger.remaining() })
		ledger.charge(oldReport)
		newReport = verifyLifecycleAssertions(after, { analysis: ledger.remaining() })
		ledger.charge(newReport)
		budget.consume(oldReport.results.length + newReport.results.length + a.size + b.size)
		reason = assertionReason(oldReport) ?? assertionReason(newReport)
		const x = new Map(oldReport.results.map(r => [JSON.stringify(r.path), r]))
		const y = new Map(newReport.results.map(r => [JSON.stringify(r.path), r]))
		for (const key of sorted(new Set([...a.keys(), ...b.keys()]), budget)) {
			budget.consume()
			const old = a.get(key)
			const next = b.get(key)
			const before = x.get(key) ?? null
			const after = y.get(key) ?? null
			const expression = !old ? 'added' : !next ? 'removed' : equalData(old.expression, next.expression, budget) ? 'same' : 'changed'
			const outcome = !before ? 'added' : !after ? 'removed' : before.status === 'incomplete' || after.status === 'incomplete' ? 'unknown' : before.status !== after.status || (before.status === 'pass' && after.status === 'pass' && before.applicability !== after.applicability) ? 'changed' : 'same'
			changes.push(Object.freeze({ path: (old ?? next)!.path, expression, outcome, before, after }))
		}
	}
	catch (error) {
		reason = exhausted(error)
	}
	return Object.freeze({ status: reason === undefined ? 'complete' : 'incomplete', ...(reason === undefined ? {} : { reason }), changes: Object.freeze(changes), before: oldReport, after: newReport, statistics: ledger.statistics() })
}

/**
 * Compare only expectations of the genuine prior generated plan. Never
 * authorize reusing actual external execution evidence or infer new coverage.
 */
export function analyzeTestPlanImpact(before: ValidLifecycleDefinition, after: ValidLifecycleDefinition, plan: TestPlan, options: TestPlanImpactOptions = {}): TestPlanImpact {
	const a = getVerifiedModel(before)
	const b = getVerifiedModel(after)
	assertTestPlanOrigin(plan, before)
	const mode = alignmentOf(options)
	const ledger = new Ledger(a, b, options)
	const budget = ledger.budget
	const changed: TestCaseImpact[] = []
	let unchanged = 0
	const base = () => ({ alignment: mode, priorPlanStatus: plan.status, unchanged, changed: Object.freeze(changed), notAnalyzed: plan.planned.cases - unchanged - changed.length, statistics: ledger.statistics() })
	try {
		const failure = alignment(a, b, budget, 'full', mode)
		if (failure)
			return Object.freeze({ ...base(), status: 'unaligned', reason: failure })
		const view = viewOf(a, b, mode, budget)
		const show = (o: BehaviorObservation): TestPlanObservation => Object.freeze({ snapshot: view.snapshot(o.snapshot), enabled: view.events(o.enabled), observables: view.observables(o.observables) })
		const entry = observe(b, b.initial, ledger)
		const initial = show(entry)
		for (const [scope, group] of plan.scopes.entries()) {
			budget.consume()
			for (const [index, c] of group.cases.entries()) {
				ledger.snapshot()
				budget.consume()
				if (!equalData(plan.initial, initial, budget)) {
					changed.push(Object.freeze({ scope, case: index, step: -1, reason: 'initial', expected: plan.initial, actual: initial }))
					continue
				}
				let source = entry
				let shownSource = initial
				let mismatch = false
				for (const [step, expected] of c.steps.entries()) {
					budget.consume()
					ledger.transition()
					if (!b.model.eventNames.has(expected.event)) {
						changed.push(Object.freeze({ scope, case: index, step, reason: 'event-removed', expected, actual: null }))
						mismatch = true
						break
					}
					budget.consume(source.enabled.length)
					const accepted = source.enabled.includes(expected.event)
					const result = accepted ? edge(b, source.snapshot, expected.event, budget) : undefined
					const target = result ? observe(b, result.transition.target, ledger) : source
					const shownTarget = result ? show(target) : shownSource
					ledger.snapshot()
					const actual = Object.freeze({ event: expected.event, source: shownSource.snapshot, accepted, snapshot: shownTarget.snapshot, enabled: shownTarget.enabled, observables: shownTarget.observables, signals: view.signals(result?.signals ?? Object.freeze([])) })
					if (!equalData(expected, actual, budget)) {
						changed.push(Object.freeze({ scope, case: index, step, reason: 'step', expected, actual }))
						mismatch = true
						break
					}
					source = target
					shownSource = shownTarget
				}
				if (!mismatch)
					unchanged++
			}
		}
		return Object.freeze({ ...base(), status: 'complete' })
	}
	catch (error) {
		return Object.freeze({ ...base(), status: 'incomplete', reason: exhausted(error) })
	}
}
