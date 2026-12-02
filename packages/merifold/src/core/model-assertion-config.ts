import type { Assertion, TransitionPredicate } from './config'
import type { EngineBudget } from './model-budget'
import type { CompiledModel } from './model-compiler'

type Data = Record<string, unknown>
type Path = readonly string[]
type Issue = (path: Path, message: string) => void

function record(value: unknown): value is Data {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exact(value: Data, required: readonly string[], optional: readonly string[] = []): boolean {
	return required.every(key => Object.hasOwn(value, key)) && Object.keys(value)
		.every(key => required.includes(key) || optional.includes(key))
}

function optionalString(value: Data, key: string) {
	return !Object.hasOwn(value, key) || typeof value[key] === 'string'
}

/** Called only on the bounded, frozen JSON snapshot from the compiler. */
function predicate(value: unknown, edge: boolean): boolean {
	if (!record(value))
		return false
	switch (value.kind) {
		case 'state':
			return exact(value, ['kind', 'is'], ['member']) && typeof value.is === 'string' && optionalString(value, 'member')
		case 'final':
		case 'deadEnd':
			return exact(value, ['kind'], ['member']) && optionalString(value, 'member')
		case 'observable':
			return exact(value, ['kind', 'name'], ['member']) && typeof value.name === 'string' && optionalString(value, 'member')
		case 'enabled':
			return exact(value, ['kind', 'event'], ['member']) && typeof value.event === 'string' && optionalString(value, 'member')
		case 'signal':
			return edge && exact(value, ['kind', 'signal'], ['count']) && typeof value.signal === 'string'
				&& (!Object.hasOwn(value, 'count') || (typeof value.count === 'number' && Number.isSafeInteger(value.count) && value.count >= 0))
		case 'unchanged':
			return edge && exact(value, ['kind'], ['member']) && optionalString(value, 'member')
		case 'not':
			return exact(value, ['kind', 'of']) && predicate(value.of, edge)
		case 'all':
		case 'any':
			return exact(value, ['kind', 'of']) && Array.isArray(value.of) && value.of.length > 0 && value.of.every(child => predicate(child, edge))
		case 'implies':
			return exact(value, ['kind', 'if', 'then']) && predicate(value.if, edge) && predicate(value.then, edge)
		default:
			return false
	}
}

function assertion(value: unknown): boolean {
	if (!record(value))
		return false
	switch (value.kind) {
		case 'invariant':
			return exact(value, ['kind', 'assert'], ['when']) && predicate(value.assert, false)
				&& (!Object.hasOwn(value, 'when') || predicate(value.when, false))
		case 'transition':
			return exact(value, ['kind', 'assert'], ['event', 'when']) && optionalString(value, 'event') && predicate(value.assert, true)
				&& (!Object.hasOwn(value, 'when') || predicate(value.when, false))
		case 'recoverability':
		case 'response':
			return exact(value, value.kind === 'response' ? ['kind', 'assert', 'within'] : ['kind', 'assert'], ['when', 'within']) && predicate(value.assert, false)
				&& (!Object.hasOwn(value, 'when') || predicate(value.when, false))
				&& (!Object.hasOwn(value, 'within') || (typeof value.within === 'number' && Number.isSafeInteger(value.within) && value.within >= 0))
		case 'reachability':
			return exact(value, ['kind', 'assert']) && predicate(value.assert, false)
		default:
			return false
	}
}

export function checkAssertionStructure(value: unknown, path: Path, issue: Issue) {
	if (!record(value)) {
		issue(path, 'Expected an assertion map.')
		return
	}
	for (const key of Object.keys(value)
		.sort()) {
		if (!assertion(value[key]))
			issue([...path, key], 'Invalid assertion or predicate structure.')
	}
}

export function checkObservableStructure(value: unknown, path: Path, issue: Issue) {
	if (!record(value)) {
		issue(path, 'Expected an observable map.')
		return
	}
	for (const key of Object.keys(value)
		.sort()) {
		if (!predicate(value[key], false))
			issue([...path, key], 'Invalid observable predicate structure.')
	}
}

/** Validate every reference, including short-circuited branches. */
function referenceVisitor(model: CompiledModel, budget: EngineBudget, issue: Issue, declaration: boolean) {
	return function visit(p: TransitionPredicate, path: Path, depth: number) {
		budget.checkDepth(depth)
		budget.consume()
		switch (p.kind) {
			case 'all':
			case 'any':
				p.of.forEach((child, i) => visit(child, [...path, 'of', String(i)], depth + 1))
				return
			case 'not':
				visit(p.of, [...path, 'of'], depth + 1)
				return
			case 'implies':
				visit(p.if, [...path, 'if'], depth + 1)
				visit(p.then, [...path, 'then'], depth + 1)
				return
			case 'signal':
				if (!model.signalNames.has(p.signal))
					issue([...path, 'signal'], 'Unknown public signal.')
				return
		}
		const selected = p.member === undefined ? model : model.kind === 'composition' ? model.members.get(p.member) : undefined
		if (!selected) {
			issue([...path, 'member'], 'Expected a direct member of this composition.')
			return
		}
		if (p.kind === 'observable') {
			if (declaration && p.member === undefined)
				issue(path, 'Observable declarations may only reference direct child observables.')
			else if (!Object.hasOwn(selected.observables ?? {}, p.name))
				issue([...path, 'name'], 'Unknown observable.')
		}
		else if (p.kind === 'state' && (selected.kind !== 'fsm' || !selected.states.has(p.is))) {
			issue([...path, 'is'], 'Expected a declared state of a visible FSM.')
		}
		else if (p.kind === 'final' && !selected.hasFinal) {
			issue(path, 'Selected model has no final contract.')
		}
		else if (p.kind === 'enabled' && !selected.eventNames.has(p.event)) {
			issue([...path, 'event'], 'Unknown public event of the selected model.')
		}
	}
}

export function checkObservableReferences(model: CompiledModel, budget: EngineBudget, issue: Issue) {
	const visit = referenceVisitor(model, budget, issue, true)
	for (const key of Object.keys(model.observables ?? {})
		.sort()) {
		visit(model.observables![key]!, [...model.path, 'observables', key], 0)
	}
}

export function checkAssertionReferences(model: CompiledModel, assertions: Readonly<Record<string, Assertion>> | undefined, budget: EngineBudget, issue: Issue) {
	if (!assertions)
		return
	const visit = referenceVisitor(model, budget, issue, false)
	for (const key of Object.keys(assertions)
		.sort()) {
		budget.consume()
		const a = assertions[key]!
		const path = [...model.path, 'assertions', key]
		if (a.kind === 'transition' && a.event !== undefined && !model.eventNames.has(a.event))
			issue([...path, 'event'], 'Unknown public event.')
		if (a.kind !== 'reachability' && a.when)
			visit(a.when, [...path, 'when'], 0)
		visit(a.assert, [...path, 'assert'], 0)
	}
}
