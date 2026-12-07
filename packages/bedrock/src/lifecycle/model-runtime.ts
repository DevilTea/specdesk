import type { CompiledModel } from './model-compiler'
import type { ReachableEntry, ValidLifecycleDefinition, VerifiedModel } from './model-definition'
import type { LifecycleSnapshot, TransitionResult } from './model-engine'
import type { EventOf, PayloadSend, PossibleFilter, StateOf, TransitionFilter, TransitionResultOf } from './model-types'
import { getVerifiedModel } from './model-definition'
import { evaluateVerifiedEdge, reachableEntry } from './model-graph'

export interface TransitionPayload<D extends ValidLifecycleDefinition, F = unknown> extends TransitionResultOf<D, F> {
	readonly runtime: LifecycleRuntime<D>
	readonly send: PayloadSend<D, F>
}

export type TransitionHandler<D extends ValidLifecycleDefinition, F = unknown> = (payload: TransitionPayload<D, F>) => unknown

export interface LifecycleRuntime<D extends ValidLifecycleDefinition = ValidLifecycleDefinition> {
	readonly currentState: StateOf<D>
	readonly isFinal: boolean
	readonly isDestroyed: boolean
	readonly can: (event: string) => boolean
	readonly send: (event: EventOf<D>) => void
	readonly onTransition: ((handler: TransitionHandler<D>) => () => void) & (<const F extends TransitionFilter<D>>(filter: F & PossibleFilter<D, F>, handler: TransitionHandler<D, F>) => () => void)
	readonly onBeforeDestroy: (handler: (runtime: LifecycleRuntime<D>) => unknown) => () => void
	readonly onAfterDestroy: (handler: () => unknown) => () => void
	readonly destroy: () => void
}

interface Filter { readonly source?: LifecycleSnapshot, readonly event?: string, readonly target?: LifecycleSnapshot }

function invalidFilter(): never {
	throw new TypeError('Invalid transition filter.')
}

function ownEntries(value: unknown): [string, unknown][] {
	if (typeof value !== 'object' || value === null)
		return invalidFilter()
	const prototype: unknown = Object.getPrototypeOf(value)
	if (prototype !== Object.prototype && prototype !== null)
		return invalidFilter()
	return Reflect.ownKeys(value)
		.map((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(value, key)
			if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value'))
				return invalidFilter()
			return [key, descriptor.value]
		})
}

function filterNode(model: CompiledModel, value: unknown): string | LifecycleSnapshot {
	if (model.kind === 'fsm') {
		if (typeof value !== 'string' || !model.states.has(value))
			return invalidFilter()
		return value
	}
	return Object.freeze(Object.fromEntries(ownEntries(value)
		.map(([key, child]) => {
			const member = model.members.get(key)
			if (!member)
				return invalidFilter()
			return [key, filterNode(member, child)]
		})))
}

function filterSnapshot(model: CompiledModel, value: unknown): LifecycleSnapshot {
	if (model.kind === 'composition')
		return filterNode(model, value) as LifecycleSnapshot
	return Object.freeze(Object.fromEntries(ownEntries(value)
		.map(([key, child]) => {
			if (key !== model.id)
				return invalidFilter()
			return [key, filterNode(model, child)]
		})))
}

function captureFilter(model: CompiledModel, input: unknown): Filter {
	try {
		const entries = ownEntries(input)
			.map(([key, value]) => {
				if (key === 'source' || key === 'target')
					return [key, filterSnapshot(model, value)] as const
				if (key === 'event' && typeof value === 'string' && model.eventNames.has(value))
					return [key, value] as const
				return invalidFilter()
			})
		return Object.freeze(Object.fromEntries(entries))
	}
	catch {
		return invalidFilter()
	}
}

function matchesSnapshot(snapshot: LifecycleSnapshot, filter: LifecycleSnapshot): boolean {
	return Object.entries(filter)
		.every(([key, expected]) => {
			if (!Object.hasOwn(snapshot, key))
				return false
			const actual = snapshot[key]!
			return typeof expected === 'string' ? actual === expected : typeof actual !== 'string' && matchesSnapshot(actual, expected)
		})
}

function matches(result: TransitionResult, filter: Filter): boolean {
	const { source, event, target } = result.transition
	return (filter.event === undefined || event === filter.event)
		&& (filter.source === undefined || matchesSnapshot(source, filter.source))
		&& (filter.target === undefined || matchesSnapshot(target, filter.target))
}

function notify<T>(handlers: Set<(value: T) => unknown>, value: T, errors: unknown[]) {
	for (const handler of [...handlers]) {
		if (!handlers.has(handler))
			continue
		try {
			handler(value)
		}
		catch (error) {
			errors.push(error)
		}
	}
}

function throwErrors(errors: unknown[]) {
	if (errors.length === 1)
		throw errors[0]
	if (errors.length > 1)
		throw new AggregateError(errors, 'Multiple runtime handlers failed.')
}

interface InternalPayload extends TransitionResult {
	readonly runtime: InternalRuntime
	readonly send: ((event: string) => void) | null
}

interface InternalRuntime {
	readonly currentState: LifecycleSnapshot
	readonly isFinal: boolean
	readonly isDestroyed: boolean
	readonly can: (event: string) => boolean
	readonly send: (event: string) => void
	readonly onTransition: (...args: [unknown] | [unknown, unknown]) => () => void
	readonly onBeforeDestroy: (handler: (runtime: InternalRuntime) => unknown) => () => void
	readonly onAfterDestroy: (handler: () => unknown) => () => void
	readonly destroy: () => void
}

function instantiate(model: VerifiedModel): InternalRuntime {
	let verified: VerifiedModel | undefined = model
	let current: ReachableEntry | undefined = reachableEntry(model, model.initial)
	const handlers = new Set<(payload: InternalPayload) => unknown>()
	const before = new Set<(runtime: InternalRuntime) => unknown>()
	const after = new Set<() => unknown>()
	const queue: string[] = []
	let dispatching = false
	let destroyRequested = false
	let destroying = false
	let isDestroyed = false

	const runtime: InternalRuntime = {
		get currentState() {
			requireAlive()
			return current!.snapshot
		},
		get isFinal() {
			requireAlive()
			return current!.final
		},
		get isDestroyed() {
			return isDestroyed
		},
		can,
		send,
		onTransition,
		onBeforeDestroy,
		onAfterDestroy,
		destroy,
	}

	function requireAlive() {
		if (isDestroyed)
			throw new Error('The runtime has been destroyed.')
	}

	function requireOperational() {
		requireAlive()
		if (destroying)
			throw new Error('The runtime is being destroyed.')
	}

	function onTransition(...args: [unknown] | [unknown, unknown]) {
		requireOperational()
		const filter = args.length === 2 ? captureFilter(verified!.model, args[0]) : undefined
		const callback = args.length === 2 ? args[1] : args[0]
		if (typeof callback !== 'function')
			throw new TypeError('Expected a transition handler.')
		const handler = (payload: InternalPayload) => {
			if (filter === undefined || matches(payload, filter))
				return (callback as (value: InternalPayload) => unknown)(payload)
			return undefined
		}
		handlers.add(handler)
		return () => {
			handlers.delete(handler)
		}
	}

	function can(event: string) {
		requireAlive()
		return current!.enabled.includes(event)
	}

	function send(event: string) {
		requireOperational()
		queue.push(event)
		if (dispatching)
			return
		const errors: unknown[] = []
		dispatching = true
		try {
			for (let index = 0; index < queue.length; index++) {
				const previous = current!
				const result = evaluateVerifiedEdge(verified!, previous, queue[index]!)
				if (!result)
					continue
				const next = reachableEntry(verified!, result.transition.target)
				current = next
				const payload: InternalPayload = Object.freeze({
					transition: Object.freeze({ source: previous.snapshot, event: result.transition.event, target: next.snapshot }),
					signals: result.signals,
					trace: result.trace,
					runtime,
					send: next.final ? null : send,
				})
				notify(handlers, payload, errors)
				if (destroyRequested) {
					performDestroy(errors)
					break
				}
			}
		}
		finally {
			queue.length = 0
			dispatching = false
		}
		throwErrors(errors)
	}

	function onBeforeDestroy(handler: (runtime: InternalRuntime) => unknown) {
		requireOperational()
		before.add(handler)
		return () => {
			before.delete(handler)
		}
	}

	function onAfterDestroy(handler: () => unknown) {
		requireOperational()
		after.add(handler)
		return () => {
			after.delete(handler)
		}
	}

	function performDestroy(errors: unknown[]) {
		destroying = true
		notify(before, runtime, errors)
		before.clear()
		handlers.clear()
		current = undefined
		verified = undefined
		isDestroyed = true
		notify(after, undefined, errors)
		after.clear()
	}

	function destroy() {
		requireOperational()
		if (dispatching) {
			destroyRequested = true
			return
		}
		const errors: unknown[] = []
		performDestroy(errors)
		throwErrors(errors)
	}

	return runtime
}

/**
 * 唯一的型別邊界：從模型推導的型別由真正、已驗證的 definition 保證；
 * 實作絕對不會捏造有型別的狀態。
 */
export function createLifecycleRuntime<D extends ValidLifecycleDefinition>(definition: D): LifecycleRuntime<D> {
	return instantiate(getVerifiedModel(definition)) as unknown as LifecycleRuntime<D>
}
