import type { DeepReadonly } from '../core/types'
import type { LifecycleConfig } from './config'
import type { CompiledComposition, CompiledModel } from './model-compiler'
import type { LifecycleDiagnostic, LifecycleDiagnosticCode } from './model-diagnostics'
import type { EngineFailure, LifecycleSnapshot, TransitionResult } from './model-engine'
import type { Factor, FactorEntry, ReachableIndex } from './model-factorization'
import type { Observables } from './model-predicates'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { compileConfig } from './model-compiler'
import { incompleteDiagnostic } from './model-diagnostics'
import { enabledEvents, evaluateTransition, initialSnapshot, isFinalSnapshot, snapshotKey } from './model-engine'
import { collectDeadEnds, compareWitness, explicitIndex, factorizedIndex, localWitness, partition, project, representative } from './model-factorization'
import { readObservables } from './model-predicates'

export type { DeepReadonly } from '../core/types'

export interface LifecycleValidationLimits {
	readonly maxWork: number
	readonly maxDataNodes: number
	readonly maxDepth: number
	/** 保留的索引項目加上額外立即建立的診斷快照的總數。 */
	readonly maxSnapshots: number
	/** 驗證期間求值的可用 macrostep 總數。 */
	readonly maxTransitions: number
	readonly maxMacrostepWork: number
}

export interface DefineLifecycleOptions {
	readonly validation?: Partial<LifecycleValidationLimits>
}

/** 預設的決定性上限，用有代表性的 fixture 校準（見驗證報告）。 */
const defaults: LifecycleValidationLimits = Object.freeze({
	maxWork: 10_000_000,
	maxDataNodes: 100_000,
	maxDepth: 128,
	maxSnapshots: 50_000,
	maxTransitions: 250_000,
	maxMacrostepWork: 250_000,
})

export interface LifecycleValidationStatistics {
	readonly status: 'complete' | 'partial'
	readonly dataNodes: number
	readonly compiledModels: number
	readonly verifiedModels: number
	/** 所有宣告實際的項目數，不是邏輯上的根數量。 */
	readonly materializedSnapshots: number
	readonly exploredTransitions: number
	readonly work: number
	readonly maxMacrostepWork: number
}

type Counters = { -readonly [K in Exclude<keyof LifecycleValidationStatistics, 'status' | 'work'>]: LifecycleValidationStatistics[K] }

declare const modelBrand: unique symbol

export interface ValidLifecycleDefinition<C extends LifecycleConfig = LifecycleConfig> {
	readonly valid: true
	readonly data: DeepReadonly<C>
	readonly diagnostics: readonly LifecycleDiagnostic[]
	readonly statistics: LifecycleValidationStatistics
	readonly [modelBrand]: C
}

export interface InvalidLifecycleDefinition {
	readonly valid: false
	readonly data: unknown
	readonly diagnostics: readonly LifecycleDiagnostic[]
	readonly statistics: LifecycleValidationStatistics
}

export type LifecycleDefinition<C extends LifecycleConfig = LifecycleConfig> = ValidLifecycleDefinition<C> | InvalidLifecycleDefinition

export interface LifecycleCounterexample {
	readonly modelPath: readonly string[]
	readonly events: readonly string[]
	readonly failure: EngineFailure
}

export interface ReachableEntry {
	readonly snapshot: LifecycleSnapshot
	readonly enabled: readonly string[]
	readonly final: boolean
}

export interface VerifiedModel {
	readonly model: CompiledModel
	readonly initial: LifecycleSnapshot
	readonly initialObservables: Observables
	readonly reachable: ReachableIndex
	readonly limits: LifecycleValidationLimits
	readonly maxMacrostepWork: number
}

const registry = new WeakMap<object, { root: VerifiedModel, assertionModels: readonly VerifiedModel[] }>()

export function limitsOf(options: DefineLifecycleOptions): LifecycleValidationLimits {
	const limits = { ...defaults, ...options.validation }
	for (const key of Object.keys(defaults) as (keyof LifecycleValidationLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid validation limit: ${key}.`)
	}
	if (limits.maxDepth > 128)
		throw new RangeError('Validation depth must not exceed 128.')
	return Object.freeze(limits)
}

function warning(code: LifecycleDiagnosticCode, path: readonly string[], message: string, snapshot?: LifecycleSnapshot): LifecycleDiagnostic {
	return Object.freeze({ code, severity: 'warning', path: Object.freeze([...path]), message, ...(snapshot === undefined ? {} : { snapshot }) })
}

function behavioralDiagnostic(model: CompiledModel, events: string[], failure: EngineFailure): LifecycleDiagnostic {
	const frame = failure.frames[failure.frames.length - 1]!
	const origin = failure.related[0]?.origin
	const path = origin?.kind === 'route'
		? [...frame.modelPath, 'routes', String(origin.routeIndex), 'to', String(origin.destinationIndex)]
		: [...frame.modelPath, 'events', frame.event]
	const counterexample: LifecycleCounterexample = Object.freeze({ modelPath: Object.freeze([...model.path]), events: Object.freeze(events), failure })
	const message = {
		ROUTE_EVENT_UNAVAILABLE: 'A required destination is unavailable.',
		INPUT_CONFLICT: 'Multiple enabled events target the same member in one batch.',
		NONTERMINATING_MACROSTEP: 'A complete semantic configuration recurs before the macrostep terminates.',
	}[failure.code]
	return Object.freeze({ code: failure.code, severity: 'error', message, path: Object.freeze(path), counterexample })
}

class ExplorationLimit extends Error {
	constructor(readonly limit: 'snapshots' | 'transitions' | 'work' | 'depth' | 'macrostep') {
		super(`Validation ${limit} budget exhausted.`)
	}
}

interface RouteUsage {
	readonly triggered: Set<number>
	readonly delivered: Set<string>
}

/**
 * Inspect only direct member results in each local batch. Child models are
 * verified separately. Count skips per destination, not per distinct signal.
 */
function recordRouteUsage(model: CompiledComposition, result: TransitionResult, usage: RouteUsage, budget: EngineBudget) {
	for (let i = 0; i < result.trace.length; i++) {
		budget.consume()
		const step = result.trace[i]!
		const counts = new Map<string, Map<string, number>>()
		for (const [member, child] of Object.entries(step.transitions)) {
			budget.consume()
			const signals = new Map<string, number>()
			for (const signal of child.signals) {
				budget.consume()
				signals.set(signal, (signals.get(signal) ?? 0) + 1)
			}
			counts.set(member, signals)
		}
		const skipped = new Map<string, number>()
		for (const entry of result.trace[i + 1]?.skipped ?? []) {
			budget.consume()
			const key = `${entry.routeIndex}:${entry.destinationIndex}`
			skipped.set(key, (skipped.get(key) ?? 0) + 1)
		}
		for (const [index, route] of model.routes.entries()) {
			budget.consume()
			const occurrences = counts.get(route.from.member)
				?.get(route.from.signal) ?? 0
			if (occurrences === 0)
				continue
			usage.triggered.add(index)
			for (const [destIndex, dest] of route.to.entries()) {
				budget.consume()
				const key = `${index}:${destIndex}`
				if (dest.optional && occurrences > (skipped.get(key) ?? 0))
					usage.delivered.add(key)
			}
		}
	}
}

interface QueueEntry {
	readonly key: string
	readonly previous: number
	readonly event: string
}

function eventSequence(queue: readonly QueueEntry[], at: number, last: string): string[] {
	const result = [last]
	for (let index = at; queue[index]!.previous !== -1; index = queue[index]!.previous)
		result.push(queue[index]!.event)
	return result.reverse()
}

function verify(model: CompiledModel, budget: EngineBudget, limits: LifecycleValidationLimits, counters: Counters, diagnostics: LifecycleDiagnostic[]): VerifiedModel | undefined {
	const initial = initialSnapshot(model, budget)
	const reachable = new Map<string, ReachableEntry>()
	const queue: QueueEntry[] = []
	const usedEvents = new Set<string>()
	const usage: RouteUsage = { triggered: new Set(), delivered: new Set() }
	let maxMacrostepWork = 0

	function discover(snapshot: LifecycleSnapshot, previous: number, event: string) {
		const key = snapshotKey(snapshot, budget)
		if (reachable.has(key))
			return
		if (counters.materializedSnapshots >= limits.maxSnapshots)
			throw new ExplorationLimit('snapshots')
		const enabled = enabledEvents(model, snapshot, budget)
		const final = isFinalSnapshot(model, snapshot, budget)
		reachable.set(key, Object.freeze({ snapshot, enabled, final }))
		queue.push({ key, previous, event })
		counters.materializedSnapshots++
	}

	discover(initial, -1, '')
	for (let i = 0; i < queue.length; i++) {
		budget.consume()
		const entry = reachable.get(queue[i]!.key)!
		for (const event of entry.enabled) {
			if (counters.exploredTransitions >= limits.maxTransitions)
				throw new ExplorationLimit('transitions')
			counters.exploredTransitions++
			const scope = budget.macrostep(limits.maxMacrostepWork)
			const outcome = evaluateTransition(model, entry.snapshot, event, scope)
			maxMacrostepWork = Math.max(maxMacrostepWork, scope.used)
			counters.maxMacrostepWork = Math.max(counters.maxMacrostepWork, scope.used)
			if (outcome.status === 'incomplete')
				throw new ExplorationLimit(outcome.limit)
			if (outcome.status === 'error') {
				diagnostics.push(behavioralDiagnostic(model, eventSequence(queue, i, event), outcome.failure))
				return undefined
			}
			if (outcome.status !== 'success')
				throw new Error('Enabled event did not produce a macrostep.')
			usedEvents.add(event)
			if (model.kind === 'composition')
				recordRouteUsage(model, outcome.result, usage, budget)
			discover(outcome.result.transition.target, i, event)
		}
	}

	// Warnings are emitted only after the model's exploration is complete.
	let hasReachableFinal = false
	const states = new Set<string>()
	for (const entry of reachable.values()) {
		budget.consume()
		if (entry.final)
			hasReachableFinal = true
		else if (entry.enabled.length === 0)
			diagnostics.push(warning('DEAD_END_STATE', model.path, 'Reachable non-final snapshot has no enabled event.', entry.snapshot))
		if (model.kind === 'fsm')
			states.add(entry.snapshot[model.id] as string)
	}
	if (model.hasFinal && !hasReachableFinal)
		diagnostics.push(warning('UNREACHABLE_FINAL', model.path, 'No final snapshot is reachable.'))
	for (const event of [...model.eventNames].sort()) {
		budget.consume()
		if (!usedEvents.has(event))
			diagnostics.push(warning('NEVER_ENABLED_EVENT', [...model.path, model.kind === 'fsm' ? 'states' : 'events', ...(model.kind === 'fsm' ? [] : [event])], `Event ${JSON.stringify(event)} is never enabled.`))
	}
	if (model.kind === 'fsm') {
		for (const state of model.states.keys()) {
			budget.consume()
			if (!states.has(state))
				diagnostics.push(warning('UNREACHABLE_STATE', [...model.path, 'states', state], 'Declared state is unreachable.'))
		}
	}
	else {
		warnRoutes(model, usage, budget, diagnostics)
	}
	counters.verifiedModels++
	return { model, initial, initialObservables: readObservables(model, initial, budget), reachable: explicitIndex(reachable), limits, maxMacrostepWork }
}

function warnRoutes(model: CompiledComposition, usage: RouteUsage, budget: EngineBudget, diagnostics: LifecycleDiagnostic[]) {
	for (const [index, route] of model.routes.entries()) {
		budget.consume()
		const path = [...model.path, 'routes', String(index)]
		if (!usage.triggered.has(index)) {
			diagnostics.push(warning('UNTRIGGERED_ROUTE', path, 'Route source is never emitted.'))
		}
		else {
			for (const [destIndex, dest] of route.to.entries()) {
				budget.consume()
				if (dest.optional && !usage.delivered.has(`${index}:${destIndex}`))
					diagnostics.push(warning('OPTIONAL_ROUTE_NEVER_DELIVERED', [...path, 'to', String(destIndex)], 'Optional destination is always unavailable when triggered.'))
			}
		}
	}
}

/**
 * Full original-model evaluation on local
 * representatives preserves route provenance, nested errors, and macrostep
 * work. Count actual explored representatives, not the logical product.
 */
function verifyFactorized(model: CompiledComposition, factors: readonly Factor[], budget: EngineBudget, limits: LifecycleValidationLimits, counters: Counters, diagnostics: LifecycleDiagnostic[]): VerifiedModel | undefined {
	const initial = initialSnapshot(model, budget)
	const usedEvents = new Set<string>()
	const usage: RouteUsage = { triggered: new Set(), delivered: new Set() }
	let maxMacrostepWork = 0
	let failure: { events: string[], failure: EngineFailure } | undefined
	for (const factor of factors) {
		const events = new Set(factor.events)
		function discover(snapshot: LifecycleSnapshot, previous?: FactorEntry, event?: string) {
			const local = project(snapshot, factor.members, budget)
			const key = snapshotKey(local, budget)
			if (factor.entries.has(key))
				return
			if (counters.materializedSnapshots >= limits.maxSnapshots)
				throw new ExplorationLimit('snapshots')
			const enabled = enabledEvents(model, snapshot, budget)
				.filter((name) => {
					budget.consume()
					return events.has(name)
				})
			budget.consume()
			const maxEvent = event === undefined || (previous?.maxEvent !== undefined && previous.maxEvent > event) ? previous?.maxEvent : event
			const entry: FactorEntry = {
				snapshot: local,
				enabled: Object.freeze(enabled),
				previous,
				event,
				depth: previous ? previous.depth + 1 : 0,
				maxEvent,
				children: [],
			}
			factor.entries.set(key, entry)
			factor.queue.push(entry)
			previous?.children.push(entry)
			counters.materializedSnapshots++
		}
		discover(initial)
		let groupFailed = false
		for (const entry of factor.queue) {
			budget.consume()
			// If an earlier group failed, only paths capable of matching or
			// improving its witness need investigation.
			if (groupFailed || (failure && entry.depth >= failure.events.length))
				break
			const snapshot = representative(initial, entry.snapshot, budget)
			for (const event of entry.enabled) {
				if (counters.exploredTransitions >= limits.maxTransitions)
					throw new ExplorationLimit('transitions')
				counters.exploredTransitions++
				const scope = budget.macrostep(limits.maxMacrostepWork)
				const outcome = evaluateTransition(model, snapshot, event, scope)
				maxMacrostepWork = Math.max(maxMacrostepWork, scope.used)
				counters.maxMacrostepWork = Math.max(counters.maxMacrostepWork, scope.used)
				if (outcome.status === 'incomplete')
					throw new ExplorationLimit(outcome.limit)
				if (outcome.status === 'error') {
					const events = [...localWitness(entry, budget), event]
					budget.consume(1 + events.length)
					if (failure)
						budget.consume(1 + Math.min(events.length, failure.events.length))
					if (!failure || compareWitness(events, failure.events) < 0)
						failure = { events, failure: outcome.failure }
					groupFailed = true
					break
				}
				if (outcome.status !== 'success')
					throw new Error('Enabled event did not produce a macrostep.')
				usedEvents.add(event)
				recordRouteUsage(model, outcome.result, usage, budget)
				discover(outcome.result.transition.target, entry, event)
			}
		}
	}
	if (failure) {
		diagnostics.push(behavioralDiagnostic(model, failure.events, failure.failure))
		return undefined
	}
	const deadEnds = collectDeadEnds(factors, budget, () => {
		if (counters.materializedSnapshots >= limits.maxSnapshots)
			throw new ExplorationLimit('snapshots')
		counters.materializedSnapshots++
	})
	for (const entry of deadEnds) {
		budget.consume()
		diagnostics.push(warning('DEAD_END_STATE', model.path, 'Reachable non-final snapshot has no enabled event.', entry.snapshot))
	}
	for (const event of [...model.eventNames].sort()) {
		budget.consume()
		if (!usedEvents.has(event))
			diagnostics.push(warning('NEVER_ENABLED_EVENT', [...model.path, 'events', event], `Event ${JSON.stringify(event)} is never enabled.`))
	}
	warnRoutes(model, usage, budget, diagnostics)
	const reachable = factorizedIndex(factors, deadEnds, initial, budget)
	counters.verifiedModels++
	return { model, initial, initialObservables: readObservables(model, initial, budget), reachable, limits, maxMacrostepWork }
}

/**
 * Keep small graphs explicit: cheap enumeration and runtime membership.
 * Child root counts bound the product even when the parent synchronizes or
 * omits events. This is a conservative size heuristic, never a proof of
 * independence. Stop multiplying once the bound exceeds the crossover.
 */
const explicitProductLimit = 256n

function largeProduct(members: Iterable<CompiledModel>, counts: ReadonlyMap<CompiledModel, bigint>, budget: EngineBudget): boolean {
	let upper = 1n
	for (const member of members) {
		budget.consume()
		upper *= counts.get(member)!
		if (upper > explicitProductLimit)
			return true
	}
	return false
}

function selectFactors(model: CompiledComposition, strategy: 'auto' | 'explicit' | 'factorized', counts: ReadonlyMap<CompiledModel, bigint>, budget: EngineBudget): Factor[] | undefined {
	if (strategy === 'explicit' || model.finalMembers || model.members.size < 2)
		return undefined
	if (strategy === 'auto' && (model.events.size < 2 || !largeProduct(model.members.values(), counts, budget)))
		return undefined
	const factors = partition(model, budget)
	if (!factors || strategy === 'factorized')
		return factors
	// A group with no public event cannot move. Ignore its theoretical
	// child cardinalities when deciding whether factorization pays off.
	const active: CompiledModel[] = []
	let activeGroups = 0
	for (const factor of factors) {
		budget.consume()
		if (factor.events.length === 0)
			continue
		activeGroups++
		for (const member of factor.members) {
			budget.consume()
			active.push(model.members.get(member)!)
		}
	}
	return activeGroups > 1 && largeProduct(active, counts, budget) ? factors : undefined
}

function warnUnused(root: CompiledModel, models: readonly CompiledModel[], budget: EngineBudget, diagnostics: LifecycleDiagnostic[]) {
	const used = new Set<CompiledModel>()
	const stack = [root]
	while (stack.length > 0) {
		budget.consume()
		const model = stack.pop()!
		if (used.has(model))
			continue
		used.add(model)
		if (model.kind === 'composition') {
			for (const member of model.members.values()) {
				budget.consume()
				stack.push(member)
			}
		}
	}
	for (const model of models) {
		budget.consume()
		if (!used.has(model))
			diagnostics.push(warning('UNUSED_DEFINITION', model.path, 'Declaration is not referenced by the root member graph.'))
	}
}

/**
 * Compile and verify a configuration before runtime creation.
 * All declared models must be verified independently.
 */
export function defineLifecycle<const C extends LifecycleConfig>(input: C, options?: DefineLifecycleOptions): LifecycleDefinition<C>
export function defineLifecycle(input: unknown, options?: DefineLifecycleOptions): LifecycleDefinition
export function defineLifecycle(input: unknown, options: DefineLifecycleOptions = {}): LifecycleDefinition {
	return defineWithStrategy(input, options, 'auto')
}

/** Private comparison entry point for differential tests and benchmarks. */
export function defineWithStrategy<const C extends LifecycleConfig>(input: C, options: DefineLifecycleOptions, strategy: 'auto' | 'explicit' | 'factorized'): LifecycleDefinition<C>
export function defineWithStrategy(input: unknown, options: DefineLifecycleOptions, strategy: 'auto' | 'explicit' | 'factorized'): LifecycleDefinition
export function defineWithStrategy(input: unknown, options: DefineLifecycleOptions, strategy: 'auto' | 'explicit' | 'factorized'): LifecycleDefinition {
	const limits = limitsOf(options)
	const budget = new EngineBudget(limits.maxWork, limits.maxDepth)
	const counters: Counters = { dataNodes: 0, compiledModels: 0, verifiedModels: 0, materializedSnapshots: 0, exploredTransitions: 0, maxMacrostepWork: 0 }
	const statistics = (status: LifecycleValidationStatistics['status']): LifecycleValidationStatistics => Object.freeze({ status, ...counters, work: budget.used })
	const compilation = compileConfig(input, budget, limits.maxDataNodes)
	counters.dataNodes = compilation.dataNodes
	const diagnostics = [...compilation.diagnostics]
	const invalid = (): InvalidLifecycleDefinition => Object.freeze({ valid: false, data: input, diagnostics: Object.freeze(diagnostics), statistics: statistics('partial') })
	if (!compilation.compiled)
		return invalid()
	counters.compiledModels = compilation.models.length
	let path: readonly string[] = []
	try {
		let root: VerifiedModel | undefined
		const assertionModels: VerifiedModel[] = []
		const counts = new Map<CompiledModel, bigint>()
		for (const model of compilation.models) {
			path = model.path
			const factors = model.kind === 'composition' ? selectFactors(model, strategy, counts, budget) : undefined
			const result = factors && model.kind === 'composition'
				? verifyFactorized(model, factors, budget, limits, counters, diagnostics)
				: verify(model, budget, limits, counters, diagnostics)
			if (!result)
				return invalid()
			counts.set(model, result.reachable.count())
			if (model.assertions && Object.keys(model.assertions).length)
				assertionModels.push(result)
			if (model === compilation.root)
				root = result
		}
		warnUnused(compilation.root, compilation.models, budget, diagnostics)
		const definition = Object.freeze({ valid: true, data: compilation.data, diagnostics: Object.freeze(diagnostics), statistics: statistics('complete') }) as ValidLifecycleDefinition
		registry.set(definition, { root: root!, assertionModels: Object.freeze(assertionModels) })
		return definition
	}
	catch (error) {
		if (!(error instanceof ExplorationLimit) && !(error instanceof EngineBudgetExceeded))
			throw error
		diagnostics.push(incompleteDiagnostic('VALIDATION_BUDGET_EXCEEDED', [...path], error.message))
		return invalid()
	}
}

function getVerifiedDefinition(definition: unknown) {
	const verified = registry.get(definition as object)
	if (!verified)
		throw new Error('Expected a valid definition produced by define().')
	return verified
}

export function getVerifiedModel(definition: unknown): VerifiedModel {
	return getVerifiedDefinition(definition).root
}

export function getAssertionModels(definition: unknown): readonly VerifiedModel[] {
	return getVerifiedDefinition(definition).assertionModels
}

export function assertValidLifecycle<C extends LifecycleConfig>(definition: LifecycleDefinition<C>): asserts definition is ValidLifecycleDefinition<C> {
	getVerifiedModel(definition)
}
