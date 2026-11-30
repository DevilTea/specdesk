import type { MemberSignal } from './config'
import type { CompiledModel } from './model-compiler'

export interface Snapshot {
	readonly [key: string]: string | Snapshot
}

type NodeState = string | Snapshot

export interface TransitionResult {
	readonly transition: {
		readonly source: Snapshot
		readonly event: string
		readonly target: Snapshot
	}
	readonly signals: readonly string[]
	readonly trace: readonly MicrostepTrace[]
}

export interface SkippedRoute {
	readonly from: MemberSignal
	readonly to: { readonly member: string, readonly event: string }
	readonly reason: 'unavailable'
	readonly routeIndex: number
	readonly destinationIndex: number
}

export interface MicrostepTrace {
	readonly transitions: Readonly<Record<string, TransitionResult>>
	readonly skipped: readonly SkippedRoute[]
}

type Origin
	= | { readonly kind: 'event', readonly destinationIndex: number }
		| { readonly kind: 'route', readonly from: MemberSignal, readonly routeIndex: number, readonly destinationIndex: number }

export interface PendingEvent {
	readonly member: string
	readonly event: string
	readonly optional: boolean
	readonly origin: Origin
}

export interface FailureFrame {
	readonly modelPath: readonly string[]
	readonly memberPath: readonly string[]
	readonly event: string
	readonly source: Snapshot
	readonly working: Snapshot
	readonly pending: readonly PendingEvent[]
	readonly trace: readonly MicrostepTrace[]
}

export interface EngineFailure {
	readonly code: 'ROUTE_EVENT_UNAVAILABLE' | 'INPUT_CONFLICT' | 'NONTERMINATING_MACROSTEP'
	readonly frames: readonly FailureFrame[]
	readonly related: readonly PendingEvent[]
	readonly cycleStart?: number
}

export type Evaluation
	= | { readonly status: 'success', readonly result: TransitionResult }
		| { readonly status: 'unavailable' }
		| { readonly status: 'error', readonly failure: EngineFailure }
		| { readonly status: 'incomplete', readonly limit: 'work' | 'depth' }

export class EngineBudgetExceeded extends Error {
	constructor(readonly limit: 'work' | 'depth') {
		super(`Engine ${limit} budget exhausted.`)
	}
}

/** Internal work accounting. S3 will share this tracker across validation calls. */
export class EngineBudget {
	#used = 0

	constructor(readonly maxWork: number, readonly maxDepth = 128) {
		if (!Number.isSafeInteger(maxWork) || maxWork < 0 || !Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > 128)
			throw new RangeError('Invalid internal engine budget.')
	}

	get used() {
		return this.#used
	}

	consume() {
		if (this.#used >= this.maxWork)
			throw new EngineBudgetExceeded('work')
		this.#used++
	}

	checkDepth(depth: number) {
		if (depth > this.maxDepth)
			throw new EngineBudgetExceeded('depth')
	}
}

function compare(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0
}

function frozenRecord<T>(entries: Iterable<readonly [string, T]>): Readonly<Record<string, T>> {
	return Object.freeze(Object.fromEntries(entries))
}

function snapshotOf(model: CompiledModel, state: NodeState): Snapshot {
	return model.kind === 'fsm' ? frozenRecord([[model.id, state as string]]) : state as Snapshot
}

function nodeOf(model: CompiledModel, snapshot: Snapshot): NodeState {
	return model.kind === 'fsm' ? snapshot[model.id]! : snapshot
}

function initialNode(model: CompiledModel, budget: EngineBudget, depth: number): NodeState {
	budget.checkDepth(depth)
	budget.consume()
	if (model.kind === 'fsm')
		return model.initial
	const members: [string, NodeState][] = []
	for (const [key, child] of model.members)
		members.push([key, initialNode(child, budget, depth + 1)])
	return frozenRecord(members)
}

export function initialSnapshot(model: CompiledModel, budget: EngineBudget): Snapshot {
	return snapshotOf(model, initialNode(model, budget, 0))
}

/** Only accepts internal, shape-correct snapshots. Public validation belongs to S3. */
function finalNode(model: CompiledModel, state: NodeState, budget: EngineBudget, depth: number): boolean {
	budget.checkDepth(depth)
	budget.consume()
	if (model.kind === 'fsm')
		return model.states.get(state as string)!.final
	if (!model.finalMembers)
		return false
	return model.finalMembers.every(key => finalNode(model.members.get(key)!, (state as Snapshot)[key]!, budget, depth + 1))
}

export function isFinalSnapshot(model: CompiledModel, snapshot: Snapshot, budget: EngineBudget): boolean {
	return finalNode(model, nodeOf(model, snapshot), budget, 0)
}

function enabledNode(model: CompiledModel, state: NodeState, event: string, budget: EngineBudget, depth: number): boolean {
	budget.checkDepth(depth)
	budget.consume()
	if (model.kind === 'fsm')
		return model.states.get(state as string)!.transitions.has(event)
	const destinations = model.events.get(event)
	if (!destinations || finalNode(model, state, budget, depth))
		return false
	return destinations.every(dest => enabledNode(model.members.get(dest.member)!, (state as Snapshot)[dest.member]!, dest.event, budget, depth + 1))
}

export function enabledEvents(model: CompiledModel, snapshot: Snapshot, budget: EngineBudget): readonly string[] {
	const state = nodeOf(model, snapshot)
	const result: string[] = []
	for (const event of [...model.eventNames].sort(compare)) {
		if (enabledNode(model, state, event, budget, 0))
			result.push(event)
	}
	return Object.freeze(result)
}

/** Collision-free structure encoding; route origins are diagnostic data, not behavior. */
function canonicalState(state: NodeState, budget: EngineBudget, depth: number): unknown {
	budget.checkDepth(depth)
	budget.consume()
	if (typeof state === 'string')
		return ['leaf', state]
	const entries: [string, unknown][] = []
	for (const key of Object.keys(state)
		.sort(compare))
		entries.push([key, canonicalState(state[key]!, budget, depth + 1)])
	return ['node', entries]
}

function configurationKey(state: Snapshot, pending: readonly PendingEvent[], budget: EngineBudget, depth: number): string {
	const events: string[] = []
	for (const input of pending) {
		budget.consume()
		events.push(JSON.stringify([input.member, input.event, input.optional]))
	}
	return JSON.stringify([canonicalState(state, budget, depth), events.sort(compare)])
}

function pendingOrder(a: PendingEvent, b: PendingEvent): number {
	return compare(a.member, b.member) || compare(a.event, b.event) || Number(a.optional) - Number(b.optional)
}

function freezePending(pending: PendingEvent[]): readonly PendingEvent[] {
	return Object.freeze(pending.sort(pendingOrder))
}

function resultOf(model: CompiledModel, source: NodeState, event: string, target: NodeState, signals: string[], trace: MicrostepTrace[]): TransitionResult {
	return Object.freeze({
		transition: Object.freeze({ source: snapshotOf(model, source), event, target: snapshotOf(model, target) }),
		signals: Object.freeze(signals),
		trace: Object.freeze(trace),
	})
}

type NodeEvaluation
	= | { readonly status: 'success', readonly state: NodeState, readonly result: TransitionResult }
		| { readonly status: 'error', readonly failure: EngineFailure }

function runNode(model: CompiledModel, source: NodeState, event: string, budget: EngineBudget, memberPath: readonly string[], depth: number): NodeEvaluation {
	budget.checkDepth(depth)
	budget.consume()
	if (model.kind === 'fsm') {
		const state = source as string
		const target = model.states.get(state)!.transitions.get(event)!
		const signals: string[] = []
		for (const [signal, filter] of model.emits) {
			budget.consume()
			if ((filter.source === undefined || filter.source === state)
				&& (filter.event === undefined || filter.event === event)
				&& (filter.target === undefined || filter.target === target)) {
				signals.push(signal)
			}
		}
		return { status: 'success', state: target, result: resultOf(model, source, event, target, signals, []) }
	}

	let working = source as Snapshot
	const signals: string[] = []
	const trace: MicrostepTrace[] = []
	const first: PendingEvent[] = []
	for (const [index, dest] of model.events.get(event)!.entries()) {
		budget.consume()
		first.push(Object.freeze({ member: dest.member, event: dest.event, optional: false, origin: Object.freeze({ kind: 'event' as const, destinationIndex: index }) }))
	}
	let pending = freezePending(first)
	const seen = new Map<string, number>()
	function frame(): FailureFrame {
		return Object.freeze({
			modelPath: Object.freeze([...model.path]),
			memberPath: Object.freeze([...memberPath]),
			event,
			source: source as Snapshot,
			working,
			pending,
			trace: Object.freeze([...trace]),
		})
	}
	function fail(code: EngineFailure['code'], related: PendingEvent[], cycleStart?: number): NodeEvaluation {
		return { status: 'error', failure: Object.freeze({
			code,
			frames: Object.freeze([frame()]),
			related: Object.freeze(related),
			...(cycleStart === undefined ? {} : { cycleStart }),
		}) }
	}

	while (pending.length) {
		budget.consume()
		const key = configurationKey(working, pending, budget, depth)
		const previous = seen.get(key)
		if (previous !== undefined)
			return fail('NONTERMINATING_MACROSTEP', [...pending], previous)
		seen.set(key, trace.length)

		// Every destination reads the same pre-batch state; do not commit a partial batch.
		const active: PendingEvent[] = []
		const skipped: SkippedRoute[] = []
		const unavailable: PendingEvent[] = []
		for (const input of pending) {
			budget.consume()
			const child = model.members.get(input.member)!
			if (enabledNode(child, working[input.member]!, input.event, budget, depth + 1)) {
				active.push(input)
			}
			else if (!input.optional) {
				unavailable.push(input)
			}
			else {
				// Only route destinations may be optional.
				const origin = input.origin as Extract<Origin, { kind: 'route' }>
				skipped.push(Object.freeze({
					from: origin.from,
					to: Object.freeze({ member: input.member, event: input.event }),
					reason: 'unavailable',
					routeIndex: origin.routeIndex,
					destinationIndex: origin.destinationIndex,
				}))
			}
		}
		if (unavailable.length)
			return fail('ROUTE_EVENT_UNAVAILABLE', unavailable)

		const byMember = new Map<string, PendingEvent[]>()
		for (const input of active) {
			budget.consume()
			const group = byMember.get(input.member) ?? []
			group.push(input)
			byMember.set(input.member, group)
		}
		for (const group of byMember.values()) {
			if (group.length > 1)
				return fail('INPUT_CONFLICT', group)
		}

		const updates = new Map<string, NodeState>()
		const transitions: [string, TransitionResult][] = []
		const emitted: [string, string][] = []
		for (const input of active) {
			budget.consume()
			const child = model.members.get(input.member)!
			const outcome = runNode(child, working[input.member]!, input.event, budget, [...memberPath, input.member], depth + 1)
			if (outcome.status === 'error') {
				return { status: 'error', failure: Object.freeze({
					...outcome.failure,
					frames: Object.freeze([frame(), ...outcome.failure.frames]),
				}) }
			}
			updates.set(input.member, outcome.state)
			transitions.push([input.member, outcome.result])
			for (const signal of outcome.result.signals) {
				budget.consume()
				emitted.push([input.member, signal])
			}
		}
		const merged: [string, NodeState][] = []
		for (const member of model.members.keys()) {
			budget.consume()
			merged.push([member, updates.get(member) ?? working[member]!])
		}
		working = frozenRecord(merged)
		trace.push(Object.freeze({ transitions: frozenRecord(transitions), skipped: Object.freeze(skipped) }))

		const next: PendingEvent[] = []
		const forwarded: string[] = []
		for (const [member, signal] of emitted) {
			for (const [name, selector] of model.emits) {
				budget.consume()
				if ('member' in selector && selector.member === member && selector.signal === signal)
					forwarded.push(name)
			}
			for (const [routeIndex, route] of model.routes.entries()) {
				budget.consume()
				if (route.from.member !== member || route.from.signal !== signal)
					continue
				for (const [destinationIndex, dest] of route.to.entries()) {
					budget.consume()
					next.push(Object.freeze({
						member: dest.member,
						event: dest.event,
						optional: dest.optional ?? false,
						origin: Object.freeze({ kind: 'route' as const, from: route.from, routeIndex, destinationIndex }),
					}))
				}
			}
		}
		// Preserve time order between batches; canonicalize simultaneous public signals.
		for (const signal of forwarded.sort(compare))
			signals.push(signal)
		pending = freezePending(next)
	}

	// A model starts a macrostep only if non-final. Completion is checked after
	// its own routes drain, even if finalMembers became final in an earlier batch.
	if (finalNode(model, working, budget, depth)) {
		for (const [signal, selector] of model.emits) {
			budget.consume()
			if ('final' in selector)
				signals.push(signal)
		}
	}
	return { status: 'success', state: working, result: resultOf(model, source, event, working, signals, trace) }
}

/**
 * Pure semantics over a compiled model and an engine-owned immutable snapshot.
 * No runtime is created; incomplete and invalid evaluations never yield a result.
 */
export function evaluateTransition(model: CompiledModel, snapshot: Snapshot, event: string, budget: EngineBudget): Evaluation {
	try {
		const source = nodeOf(model, snapshot)
		if (!enabledNode(model, source, event, budget, 0))
			return { status: 'unavailable' }
		const outcome = runNode(model, source, event, budget, [], 0)
		return outcome.status === 'error' ? outcome : { status: 'success', result: outcome.result }
	}
	catch (error) {
		if (error instanceof EngineBudgetExceeded)
			return { status: 'incomplete', limit: error.limit }
		throw error
	}
}
