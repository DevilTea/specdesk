import type { BudgetLimit } from './model-budget'
import type { CompiledFSM, CompiledModel } from './model-compiler'
import type { ReachableEntry, ValidLifecycleDefinition, VerifiedModel } from './model-definition'
import type { LifecycleSnapshot, TransitionResult } from './model-engine'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { getVerifiedModel } from './model-definition'
import { evaluateTransition } from './model-engine'
import { readObservables } from './model-predicates'

export class LifecycleSnapshotError extends Error {
	constructor(readonly code: 'INVALID_SNAPSHOT' | 'UNKNOWN_STATE' | 'UNREACHABLE_SNAPSHOT', readonly path: readonly string[]) {
		super({
			INVALID_SNAPSHOT: 'Expected a complete plain-data snapshot.',
			UNKNOWN_STATE: 'Snapshot contains an unknown state key.',
			UNREACHABLE_SNAPSHOT: 'Snapshot is not reachable from the initial state.',
		}[code])
	}
}

function fields(value: unknown, keys: readonly string[], path: readonly string[]): readonly unknown[] {
	if (typeof value !== 'object' || value === null)
		throw new LifecycleSnapshotError('INVALID_SNAPSHOT', path)
	const prototype: unknown = Object.getPrototypeOf(value)
	if (prototype !== Object.prototype && prototype !== null)
		throw new LifecycleSnapshotError('INVALID_SNAPSHOT', path)
	if (Reflect.ownKeys(value).length !== keys.length)
		throw new LifecycleSnapshotError('INVALID_SNAPSHOT', path)
	return keys.map((key) => {
		const descriptor = Object.getOwnPropertyDescriptor(value, key)
		if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
			throw new LifecycleSnapshotError('INVALID_SNAPSHOT', [...path, key])
		return descriptor.value
	})
}

function normalizeNode(model: CompiledModel, value: unknown, path: readonly string[]): string | LifecycleSnapshot {
	if (model.kind === 'fsm') {
		if (typeof value !== 'string')
			throw new LifecycleSnapshotError('INVALID_SNAPSHOT', path)
		if (!model.states.has(value))
			throw new LifecycleSnapshotError('UNKNOWN_STATE', path)
		return value
	}
	const keys = [...model.members.keys()]
	const values = fields(value, keys, path)
	return Object.freeze(Object.fromEntries(keys.map((key, index) => [key, normalizeNode(model.members.get(key)!, values[index], [...path, key])])))
}

export function reachableEntry(verified: VerifiedModel, value: unknown): ReachableEntry {
	let snapshot: LifecycleSnapshot
	try {
		const { model } = verified
		snapshot = model.kind === 'fsm'
			? Object.freeze(Object.fromEntries([[model.id, normalizeNode(model, fields(value, [model.id], [])[0], [model.id])]]))
			: normalizeNode(model, value, []) as LifecycleSnapshot
	}
	catch (error) {
		if (error instanceof LifecycleSnapshotError)
			throw error
		throw new LifecycleSnapshotError('INVALID_SNAPSHOT', [])
	}
	const entry = verified.reachable.lookup(snapshot, new EngineBudget(verified.limits.maxWork, verified.limits.maxDepth))
	if (!entry)
		throw new LifecycleSnapshotError('UNREACHABLE_SNAPSHOT', [])
	return entry
}

export function getInitialState(definition: ValidLifecycleDefinition): LifecycleSnapshot {
	return getVerifiedModel(definition).initial
}

export class ObservableBudgetError extends Error {
	constructor(readonly reason: BudgetLimit) {
		super(`Observable evaluation budget exhausted: ${reason}`)
	}
}

export function getObservables(definition: ValidLifecycleDefinition, snapshot: unknown) {
	const v = getVerifiedModel(definition)
	try {
		const entry = reachableEntry(v, snapshot)
		return readObservables(v.model, entry.snapshot, new EngineBudget(v.limits.maxWork, v.limits.maxDepth))
	}
	catch (error) {
		if (error instanceof EngineBudgetExceeded)
			throw new ObservableBudgetError(error.limit)
		throw error
	}
}

export function getEnabledEvents(definition: ValidLifecycleDefinition, snapshot: unknown): readonly string[] {
	return reachableEntry(getVerifiedModel(definition), snapshot).enabled
}

export function isFinalState(definition: ValidLifecycleDefinition, snapshot: unknown): boolean {
	return reachableEntry(getVerifiedModel(definition), snapshot).final
}

/**
 * Evaluates the already-verified edge, with the model's measured macrostep
 * bound rather than an unrelated default budget. No caller snapshot escapes.
 */
export function evaluateVerifiedEdge(verified: VerifiedModel, entry: ReachableEntry, event: string): TransitionResult | undefined {
	if (!entry.enabled.includes(event))
		return undefined
	const outcome = evaluateTransition(verified.model, entry.snapshot, event, new EngineBudget(verified.maxMacrostepWork, verified.limits.maxDepth))
	if (outcome.status !== 'success')
		throw new Error('Verified transition failed during evaluation.')
	return outcome.result
}

export function transition(definition: ValidLifecycleDefinition, snapshot: unknown, event: string): TransitionResult | undefined {
	const verified = getVerifiedModel(definition)
	return evaluateVerifiedEdge(verified, reachableEntry(verified, snapshot), event)
}

function snapshots(entries: () => Iterable<ReachableEntry>): Iterable<LifecycleSnapshot> {
	return {
		* [Symbol.iterator]() {
			for (const entry of entries())
				yield entry.snapshot
		},
	}
}

export function getReachableStateCount(definition: ValidLifecycleDefinition): bigint {
	return getVerifiedModel(definition).reachable.count()
}

export function getReachableStates(definition: ValidLifecycleDefinition): Iterable<LifecycleSnapshot> {
	return snapshots(getVerifiedModel(definition).reachable.values)
}

export function getFinalStates(definition: ValidLifecycleDefinition): Iterable<LifecycleSnapshot> {
	return snapshots(getVerifiedModel(definition).reachable.finals)
}

export function getDeadEndStates(definition: ValidLifecycleDefinition): Iterable<LifecycleSnapshot> {
	return snapshots(getVerifiedModel(definition).reachable.deadEnds)
}

export function getReachableTransitions(definition: ValidLifecycleDefinition): Iterable<TransitionResult> {
	const verified = getVerifiedModel(definition)
	return {
		* [Symbol.iterator]() {
			for (const entry of verified.reachable.values()) {
				for (const event of entry.enabled)
					yield evaluateVerifiedEdge(verified, entry, event)!
			}
		},
	}
}

function fsm(verified: VerifiedModel): CompiledFSM {
	if (verified.model.kind !== 'fsm')
		throw new Error('Declared structure analysis requires an FSM definition.')
	return verified.model
}

export interface DeclaredTransition {
	readonly source: string
	readonly event: string
	readonly target: string
}

export function getDeclaredStates(definition: ValidLifecycleDefinition): readonly string[] {
	return Object.freeze([...fsm(getVerifiedModel(definition)).states.keys()])
}

export function getDeclaredTransitions(definition: ValidLifecycleDefinition): readonly DeclaredTransition[] {
	const result: DeclaredTransition[] = []
	for (const [source, state] of fsm(getVerifiedModel(definition)).states) {
		for (const [event, target] of state.transitions)
			result.push(Object.freeze({ source, event, target }))
	}
	return Object.freeze(result)
}

export function getUnreachableStates(definition: ValidLifecycleDefinition): readonly string[] {
	const verified = getVerifiedModel(definition)
	const model = fsm(verified)
	const reachable = new Set([...verified.reachable.values()].map(entry => entry.snapshot[model.id]))
	return Object.freeze([...model.states.keys()].filter(state => !reachable.has(state)))
}
