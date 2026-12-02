import type { Assertion, CompositionConfig, Config, FSMConfig, FSMTransitionFilter, MemberEvent, MemberSignal, Route, SnapshotPredicate } from './config'
import type { Diagnostic, DiagnosticCode } from './model-diagnostics'
import { checkAssertionReferences, checkAssertionStructure, checkObservableReferences, checkObservableStructure } from './model-assertion-config'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { errorDiagnostic, incompleteDiagnostic } from './model-diagnostics'

interface CompiledBase {
	readonly id: string
	readonly path: readonly string[]
	readonly eventNames: ReadonlySet<string>
	readonly signalNames: ReadonlySet<string>
	readonly hasFinal: boolean
	readonly assertions: Readonly<Record<string, Assertion>> | undefined
	readonly observables: Readonly<Record<string, SnapshotPredicate>> | undefined
}

export interface CompiledFSM extends CompiledBase {
	readonly kind: 'fsm'
	readonly initial: string
	readonly states: ReadonlyMap<string, { readonly final: boolean, readonly transitions: ReadonlyMap<string, string> }>
	readonly emits: ReadonlyMap<string, FSMTransitionFilter>
}

export interface CompiledComposition extends CompiledBase {
	readonly kind: 'composition'
	readonly members: ReadonlyMap<string, CompiledModel>
	readonly events: ReadonlyMap<string, readonly MemberEvent[]>
	readonly routes: readonly Route[]
	readonly emits: ReadonlyMap<string, MemberSignal | { readonly final: true }>
	readonly finalMembers: readonly string[] | undefined
}

export type CompiledModel = CompiledFSM | CompiledComposition

/** Structural compilation is deliberately not a ValidDefinition. Behavioral verification is a separate step. */
type CompilationOutcome
	= | { readonly compiled: true, readonly data: Config, readonly diagnostics: readonly Diagnostic[], readonly root: CompiledModel, readonly models: readonly CompiledModel[] }
		| { readonly compiled: false, readonly data: unknown, readonly diagnostics: readonly Diagnostic[], readonly phase: 'data' | 'structure' | 'references' }

export type CompilationResult = CompilationOutcome & { readonly dataNodes: number }

type Path = readonly string[]
type Issue = (code: DiagnosticCode, path: Path, message: string) => void
type RecordData = Record<string, unknown>

function record(value: unknown): value is RecordData {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(value: RecordData, key: string): unknown {
	return Object.hasOwn(value, key) ? value[key] : undefined
}

function entries<T>(value: Readonly<Record<string, T>> | undefined): [string, T][] {
	return Object.entries(value ?? {})
		.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
}

export class DataFailure extends Error {
	constructor(readonly path: Path, readonly incomplete: boolean) {
		super(incomplete ? 'Configuration snapshot budget exhausted.' : 'Expected plain, acyclic JSON-compatible data.')
	}
}

export function snapshot(input: unknown, budget: EngineBudget, maxDataNodes: number, count: { nodes: number }): unknown {
	const ancestors = new Set<object>()
	function visit(value: unknown, path: Path, depth: number): unknown {
		if (count.nodes >= maxDataNodes || depth > budget.maxDepth)
			throw new DataFailure(path, true)
		budget.consume()
		count.nodes++
		if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
			return value
		if (typeof value !== 'object' || ancestors.has(value))
			throw new DataFailure(path, false)
		const array = Array.isArray(value)
		const prototype: unknown = Object.getPrototypeOf(value)
		if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
			throw new DataFailure(path, false)
		ancestors.add(value)
		const keys = Reflect.ownKeys(value)
		if (keys.length > maxDataNodes - count.nodes + (array ? 1 : 0))
			throw new DataFailure(path, true)
		const pairs: [string, unknown][] = []
		for (const key of keys) {
			if (array && key === 'length')
				continue
			if (typeof key !== 'string')
				throw new DataFailure(path, false)
			const descriptor = Object.getOwnPropertyDescriptor(value, key)!
			const childPath = [...path, key]
			if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
				throw new DataFailure(childPath, false)
			pairs.push([key, visit(descriptor.value, childPath, depth + 1)])
		}
		ancestors.delete(value)
		if (array) {
			if (pairs.length !== value.length || pairs.some(([key], index) => key !== String(index)))
				throw new DataFailure(path, false)
			return Object.freeze(pairs.map(([, child]) => child))
		}
		return Object.freeze(Object.fromEntries(pairs))
	}
	return visit(input, [], 0)
}

function stringMap(value: unknown): value is Record<string, string> {
	return record(value) && Object.values(value)
		.every(item => typeof item === 'string')
}

function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): value is RecordData {
	return record(value)
		&& required.every(key => Object.hasOwn(value, key))
		&& Object.keys(value)
			.every(key => required.includes(key) || optional.includes(key))
}

function memberEvent(value: unknown, optional: boolean): boolean {
	return exact(value, ['member', 'event'], optional ? ['optional'] : [])
		&& typeof value.member === 'string' && typeof value.event === 'string'
		&& (!Object.hasOwn(value, 'optional') || typeof value.optional === 'boolean')
}

function memberSignal(value: unknown): boolean {
	return exact(value, ['member', 'signal']) && typeof value.member === 'string' && typeof value.signal === 'string'
}

function filter(value: unknown): boolean {
	return exact(value, [], ['source', 'event', 'target'])
		&& Object.keys(value).length > 0 && Object.values(value)
		.every(item => typeof item === 'string')
}

function structure(value: unknown, path: Path, issue: Issue): void {
	const invalid = (suffix: Path, message: string) => issue('INVALID_CONFIG', [...path, ...suffix], message)
	if (!record(value)) {
		invalid([], 'Expected a configuration object.')
		return
	}
	const kind = own(value, 'kind')
	if (typeof own(value, 'id') !== 'string' || value.id === '')
		issue('INVALID_ID', [...path, 'id'], 'Expected a non-empty model id.')
	if (kind !== 'fsm' && kind !== 'composition') {
		invalid(['kind'], 'Expected fsm or composition.')
		return
	}
	if (Object.hasOwn(value, 'assertions'))
		checkAssertionStructure(value.assertions, [...path, 'assertions'], (path, message) => issue('INVALID_ASSERTION', path, message))
	if (Object.hasOwn(value, 'observables'))
		checkObservableStructure(value.observables, [...path, 'observables'], (path, message) => issue('INVALID_OBSERVABLE', path, message))
	const forbidden = kind === 'fsm' ? ['defs', 'members', 'events', 'routes', 'finalMembers'] : ['initial', 'states']
	for (const key of forbidden) {
		if (Object.hasOwn(value, key))
			invalid([key], 'Field is not applicable to this model kind.')
	}
	if (kind === 'fsm') {
		if (typeof own(value, 'initial') !== 'string')
			issue('INVALID_INITIAL', [...path, 'initial'], 'Expected a state key.')
		const states = own(value, 'states')
		if (!record(states) || Object.keys(states).length === 0) {
			issue('INVALID_STATES', [...path, 'states'], 'Expected a non-empty state map.')
		}
		else {
			for (const [key, state] of entries(states)) {
				const p = [...path, 'states', key]
				if (!record(state)) {
					issue('INVALID_STATE', p, 'Expected a state object.')
					continue
				}
				const type = own(state, 'type')
				const on = own(state, 'on')
				if (type !== undefined && type !== 'final')
					issue('INVALID_STATE_TYPE', [...p, 'type'], 'Expected final or an omitted state type.')
				if (on !== undefined && !stringMap(on))
					issue('INVALID_TRANSITIONS', [...p, 'on'], 'Expected an event-to-state map.')
				else if (type === 'final' && on !== undefined && Object.keys(on).length > 0)
					issue('FINAL_STATE_HAS_TRANSITIONS', [...p, 'on'], 'Final states cannot have outgoing edges.')
			}
		}
	}
	else {
		const defs = own(value, 'defs')
		if (defs !== undefined) {
			if (!record(defs)) {
				invalid(['defs'], 'Expected a definition map.')
			}
			else {
				for (const [key, config] of entries(defs))
					structure(config, [...path, 'defs', key], issue)
			}
		}
		const members = own(value, 'members')
		if (!stringMap(members) || Object.keys(members).length === 0)
			invalid(['members'], 'Expected a non-empty member-to-definition map.')
		const events = own(value, 'events')
		if (events !== undefined) {
			if (!record(events)) {
				invalid(['events'], 'Expected an event map.')
			}
			else {
				for (const [key, destinations] of entries(events)) {
					if (!Array.isArray(destinations) || destinations.length === 0 || !destinations.every(item => memberEvent(item, false)))
						invalid(['events', key], 'Expected a non-empty array of member events.')
				}
			}
		}
		const routes = own(value, 'routes')
		if (routes !== undefined) {
			if (!Array.isArray(routes)) {
				invalid(['routes'], 'Expected a route array.')
			}
			else {
				routes.forEach((route, index) => {
					if (!exact(route, ['from', 'to']) || !memberSignal(route.from) || !Array.isArray(route.to) || !route.to.length || !route.to.every(item => memberEvent(item, true)))
						invalid(['routes', String(index)], 'Expected a signal source and non-empty event destinations.')
				})
			}
		}
		const final = own(value, 'finalMembers')
		if (final !== undefined && (!Array.isArray(final) || final.length === 0 || !final.every(key => typeof key === 'string') || new Set(final).size !== final.length))
			invalid(['finalMembers'], 'Expected unique, non-empty final member keys.')
	}
	const emits = own(value, 'emits')
	if (emits !== undefined) {
		if (!record(emits)) {
			invalid(['emits'], 'Expected a signal map.')
		}
		else {
			for (const [key, selector] of entries(emits)) {
				if (!(kind === 'fsm' ? filter(selector) : memberSignal(selector) || (exact(selector, ['final']) && selector.final === true)))
					invalid(['emits', key], 'Invalid signal selector.')
			}
		}
	}
}

interface Scope {
	readonly local: Map<string, Declaration>
	readonly outer: Scope | undefined
}

interface Declaration {
	readonly config: Config
	readonly path: Path
	readonly scope: Scope
	readonly members: Map<string, Declaration>
}

function collect(config: Config, path: Path, outer: Scope | undefined, all: Declaration[], budget: EngineBudget): Declaration {
	budget.consume()
	const scope: Scope = { local: new Map(), outer }
	const declaration = { config, path, scope, members: new Map<string, Declaration>() }
	all.push(declaration)
	if (config.kind === 'composition') {
		for (const [key, child] of entries(config.defs))
			scope.local.set(key, collect(child, [...path, 'defs', key], scope, all, budget))
	}
	return declaration
}

function resolve(key: string, scope: Scope | undefined, budget: EngineBudget): Declaration | undefined {
	for (; scope; scope = scope.outer) {
		budget.consume()
		const found = scope.local.get(key)
		if (found)
			return found
	}
	return undefined
}

/** Iterative DFS avoids call-stack growth from long reference chains. */
function dependencyOrder(all: readonly Declaration[], issue: Issue, budget: EngineBudget): Declaration[] {
	const marks = new Map<Declaration, 'visiting' | 'done'>()
	const ordered: Declaration[] = []
	for (const declaration of all) {
		budget.consume()
		if (marks.has(declaration))
			continue
		marks.set(declaration, 'visiting')
		const stack = [{ declaration, edges: declaration.members.entries() }]
		while (stack.length) {
			budget.consume()
			const frame = stack[stack.length - 1]!
			const edge = frame.edges.next()
			if (edge.done) {
				marks.set(frame.declaration, 'done')
				ordered.push(frame.declaration)
				stack.pop()
				continue
			}
			const [member, target] = edge.value
			const mark = marks.get(target)
			if (mark === 'visiting') {
				issue('DEFINITION_CYCLE', [...frame.declaration.path, 'members', member], 'Definition reference cycle.')
			}
			else if (mark !== 'done') {
				marks.set(target, 'visiting')
				stack.push({ declaration: target, edges: target.members.entries() })
			}
		}
	}
	return ordered
}

function compileFSM(config: FSMConfig, path: Path, issue: Issue, budget: EngineBudget): CompiledFSM {
	const states = new Map<string, { final: boolean, transitions: ReadonlyMap<string, string> }>()
	const eventNames = new Set<string>()
	const emits = new Map(entries(config.emits))
	const unmatched = new Map<string, string[]>()
	for (const [signal, selector] of emits) {
		budget.consume()
		const key = JSON.stringify([selector.source ?? null, selector.event ?? null, selector.target ?? null])
		const signals = unmatched.get(key) ?? []
		signals.push(signal)
		unmatched.set(key, signals)
	}
	for (const [key, state] of entries(config.states)) {
		budget.consume()
		const transitions = new Map(entries(state.on))
		states.set(key, { final: state.type === 'final', transitions })
		for (const [event, target] of transitions) {
			budget.consume(8)
			eventNames.add(event)
			if (!Object.hasOwn(config.states, target))
				issue('UNKNOWN_TRANSITION_TARGET', [...path, 'states', key, 'on', event], 'Unknown transition target.')
			// Seven non-empty filter masks; no Cartesian scan of edges × signals.
			for (const source of [key, null]) {
				for (const name of [event, null]) {
					for (const destination of [target, null]) {
						if (source !== null || name !== null || destination !== null)
							unmatched.delete(JSON.stringify([source, name, destination]))
					}
				}
			}
		}
	}
	if (!states.has(config.initial))
		issue('UNKNOWN_INITIAL_STATE', [...path, 'initial'], 'Unknown initial state.')
	for (const signals of unmatched.values()) {
		for (const signal of signals)
			issue('UNMATCHED_SIGNAL_FILTER', [...path, 'emits', signal], 'Signal filter matches no declared transition.')
	}
	return { kind: 'fsm', id: config.id, path, assertions: config.assertions, observables: config.observables, initial: config.initial, states, emits, eventNames, signalNames: new Set(emits.keys()), hasFinal: [...states.values()].some(state => state.final) }
}

function compileComposition(config: CompositionConfig, declaration: Declaration, compiled: ReadonlyMap<Declaration, CompiledModel>, issue: Issue, budget: EngineBudget): CompiledComposition {
	const { path } = declaration
	budget.consume(declaration.members.size)
	const members = new Map([...declaration.members].map(([key, target]) => [key, compiled.get(target)!]))
	const events = new Map(entries(config.events))
	const emits = new Map(entries(config.emits))
	const routes = config.routes ?? []
	function reference(ref: MemberEvent | MemberSignal, at: Path, kind: 'event' | 'signal') {
		budget.consume()
		const member = members.get(ref.member)
		if (!member) {
			issue('UNKNOWN_MEMBER', [...at, 'member'], 'Unknown direct member.')
			return
		}
		if (kind === 'event' && 'event' in ref && !member.eventNames.has(ref.event))
			issue('UNKNOWN_EVENT', [...at, 'event'], 'Unknown member event.')
		if (kind === 'signal' && 'signal' in ref && !member.signalNames.has(ref.signal))
			issue('UNKNOWN_SIGNAL', [...at, 'signal'], 'Unknown member signal.')
	}
	for (const [key, destinations] of events)
		destinations.forEach((dest, i) => reference(dest, [...path, 'events', key, String(i)], 'event'))
	routes.forEach((route, i) => {
		const at = [...path, 'routes', String(i)]
		reference(route.from, [...at, 'from'], 'signal')
		route.to.forEach((dest, j) => reference(dest, [...at, 'to', String(j)], 'event'))
	})
	for (const [key, selector] of emits) {
		budget.consume()
		const at = [...path, 'emits', key]
		if ('final' in selector) {
			if (config.finalMembers === undefined)
				issue('INVALID_FINAL_CONTRACT', at, 'Final signal requires finalMembers.')
		}
		else {
			reference(selector, at, 'signal')
		}
	}
	config.finalMembers?.forEach((key, i) => {
		budget.consume()
		const member = members.get(key)
		const at = [...path, 'finalMembers', String(i)]
		if (!member)
			issue('UNKNOWN_MEMBER', at, 'Unknown final member.')
		else if (!member.hasFinal)
			issue('INVALID_FINAL_CONTRACT', at, 'Final member has no completion contract.')
	})
	return { kind: 'composition', id: config.id, path, assertions: config.assertions, observables: config.observables, members, events, routes, emits, finalMembers: config.finalMembers, eventNames: new Set(events.keys()), signalNames: new Set(emits.keys()), hasFinal: config.finalMembers !== undefined }
}

export function compileConfig(input: unknown, budget = new EngineBudget(10_000_000), maxDataNodes = 100_000): CompilationResult {
	const count = { nodes: 0 }
	const diagnostics: Diagnostic[] = []
	const issue: Issue = (code, path, message) => {
		diagnostics.push(errorDiagnostic(code, [...path], message))
	}
	const fail = (phase: 'data' | 'structure' | 'references'): CompilationResult => ({ compiled: false, data: input, phase, dataNodes: count.nodes, diagnostics: Object.freeze(diagnostics) })
	let data: unknown
	try {
		data = snapshot(input, budget, maxDataNodes, count)
	}
	catch (error) {
		if (error instanceof EngineBudgetExceeded)
			diagnostics.push(incompleteDiagnostic('VALIDATION_BUDGET_EXCEEDED', [], error.message))
		else if (error instanceof DataFailure && error.incomplete)
			diagnostics.push(incompleteDiagnostic('VALIDATION_BUDGET_EXCEEDED', [...error.path], error.message))
		else
			issue('INVALID_DATA', error instanceof DataFailure ? error.path : [], 'Expected inspectable JSON-compatible data.')
		return fail('data')
	}
	let phase: 'structure' | 'references' = 'structure'
	try {
		// The structure pass visits at most the captured data tree. Charge the
		// whole tree up front, independently of whether a field is metadata.
		budget.consume(count.nodes)
		structure(data, [], issue)
		if (diagnostics.length)
			return fail('structure')
		phase = 'references'
		const config = data as Config
		const all: Declaration[] = []
		const root = collect(config, [], undefined, all, budget)
		for (const declaration of all) {
			budget.consume()
			if (declaration.config.kind !== 'composition')
				continue
			for (const [member, key] of entries(declaration.config.members)) {
				const target = resolve(key, declaration.scope, budget)
				if (!target)
					issue('UNKNOWN_DEFINITION', [...declaration.path, 'members', member], 'Unknown definition key.')
				else
					declaration.members.set(member, target)
			}
		}
		const order = dependencyOrder(all, issue, budget)
		if (diagnostics.length)
			return fail('references')
		const compiled = new Map<Declaration, CompiledModel>()
		for (const declaration of order) {
			budget.consume()
			const model = declaration.config.kind === 'fsm'
				? compileFSM(declaration.config, declaration.path, issue, budget)
				: compileComposition(declaration.config, declaration, compiled, issue, budget)
			checkObservableReferences(model, budget, (path, message) => issue('INVALID_OBSERVABLE', path, message))
			checkAssertionReferences(model, model.assertions, budget, (path, message) => issue('INVALID_ASSERTION', path, message))
			compiled.set(declaration, model)
		}
		if (diagnostics.length)
			return fail('references')
		return { compiled: true, data: config, dataNodes: count.nodes, diagnostics: Object.freeze(diagnostics), root: compiled.get(root)!, models: Object.freeze([...compiled.values()]) }
	}
	catch (error) {
		if (!(error instanceof EngineBudgetExceeded))
			throw error
		diagnostics.push(incompleteDiagnostic('VALIDATION_BUDGET_EXCEEDED', [], error.message))
		return fail(phase)
	}
}
