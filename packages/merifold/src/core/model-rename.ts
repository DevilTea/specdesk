import type { Assertion, CompositionConfig, Config, FSMConfig, MemberEvent, MemberSignal, Route, TransitionPredicate } from './config'
import type { CompiledComposition, CompiledModel } from './model-compiler'
import type { DeepReadonly, DefineOptions } from './model-definition'
import type { Diagnostic } from './model-diagnostics'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { compileConfig, DataFailure, snapshot } from './model-compiler'
import { limitsOf } from './model-definition'
import { errorDiagnostic, incompleteDiagnostic } from './model-diagnostics'

export type RenameKind = 'state' | 'event' | 'signal' | 'observable' | 'member'
/** Renames one lexical name of the declaration at `path` (default: the root). */
export interface Rename {
	readonly kind: RenameKind
	readonly path?: readonly string[]
	readonly from: string
	readonly to: string
}
/** One rewritten key or value, addressed by its location in the returned Config. */
export interface RenameChange {
	readonly path: readonly string[]
	readonly before: string
	readonly after: string
}
export type RenameResult
	= | { readonly ok: true, readonly config: DeepReadonly<Config>, readonly changes: readonly RenameChange[] }
		| { readonly ok: false, readonly diagnostics: readonly Diagnostic[] }

type Path = readonly string[]
type Names = ReadonlyMap<string, string>
interface Tables { readonly state: Names, readonly event: Names, readonly signal: Names, readonly observable: Names, readonly member: Names }

const kinds: readonly RenameKind[] = ['state', 'event', 'signal', 'observable', 'member']
const none: Names = new Map()
const pathKey = (path: Path) => JSON.stringify(path)

function shape(value: unknown): value is Rename {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	const rename = value as Record<string, unknown>
	return Object.keys(rename)
		.every(key => key === 'kind' || key === 'path' || key === 'from' || key === 'to')
		&& kinds.includes(rename.kind as RenameKind)
		&& typeof rename.from === 'string' && typeof rename.to === 'string'
		&& (rename.path === undefined || (Array.isArray(rename.path) && rename.path.every(segment => typeof segment === 'string')))
}

/** The names a declaration owns for each rename kind. */
function namesOf(model: CompiledModel, kind: RenameKind): ReadonlySet<string> | undefined {
	switch (kind) {
		case 'state':
			return model.kind === 'fsm' ? new Set(model.states.keys()) : undefined
		case 'member':
			return model.kind === 'composition' ? new Set(model.members.keys()) : undefined
		case 'event':
			return model.eventNames
		case 'signal':
			return model.signalNames
		case 'observable':
			return new Set(Object.keys(model.observables ?? {}))
	}
}

/**
 * Atomically renames lexical names and every reference to them, including
 * references from compositions whose members resolve to the renamed
 * declaration. Unknown metadata fields are preserved verbatim. All renames are
 * applied simultaneously from the original names, so swaps are allowed; the
 * renamed names of each declaration and kind must remain distinct.
 */
export function renameConfig(input: unknown, renames: readonly Rename[], options: DefineOptions = {}): RenameResult {
	const limits = limitsOf(options)
	const budget = new EngineBudget(limits.maxWork, limits.maxDepth)
	const failure = (diagnostics: readonly Diagnostic[]): RenameResult => Object.freeze({ ok: false, diagnostics: Object.freeze([...diagnostics]) })
	try {
		const compiled = compileConfig(input, budget, limits.maxDataNodes)
		if (!compiled.compiled)
			return failure(compiled.diagnostics)
		// Snapshot renames like Config data: own enumerable plain JSON only, charged per node.
		let entries: unknown
		try {
			entries = snapshot(renames, budget, limits.maxDataNodes, { nodes: 0 })
		}
		catch (error) {
			if (!(error instanceof DataFailure))
				throw error
			const at = ['renames', ...error.path]
			return failure([error.incomplete ? incompleteDiagnostic('VALIDATION_BUDGET_EXCEEDED', at, error.message) : errorDiagnostic('INVALID_RENAME', at, 'Expected plain JSON-compatible rename data.')])
		}
		if (!Array.isArray(entries))
			return failure([errorDiagnostic('INVALID_RENAME', ['renames'], 'Expected an array of renames.')])
		const diagnostics: Diagnostic[] = []
		const invalid = (index: number, field: string | undefined, message: string): void => {
			diagnostics.push(errorDiagnostic('INVALID_RENAME', field === undefined ? ['renames', String(index)] : ['renames', String(index), field], message))
		}
		const models = new Map(compiled.models.map(model => [pathKey(model.path), model]))
		const maps = new Map<string, Map<RenameKind, Map<string, string>>>()
		const origin = new Map<string, number[]>()
		const nameSets = new Map<string, ReadonlySet<string> | undefined>()
		/** Names are materialized and charged once per declaration and kind. */
		const namesFor = (model: CompiledModel, kind: RenameKind) => {
			const cacheKey = JSON.stringify([model.path, kind])
			if (!nameSets.has(cacheKey)) {
				const names = namesOf(model, kind)
				budget.consume(1 + (names?.size ?? 0))
				nameSets.set(cacheKey, names)
			}
			return nameSets.get(cacheKey)
		}
		entries.forEach((rename: unknown, index) => {
			if (!shape(rename))
				return invalid(index, undefined, 'Expected { kind, path?, from, to } with a supported kind.')
			const key = pathKey(rename.path ?? [])
			const model = models.get(key)
			if (!model)
				return invalid(index, 'path', 'Expected the path of a declared model.')
			const names = namesFor(model, rename.kind)
			if (!names)
				return invalid(index, 'kind', `A ${model.kind} declaration has no ${rename.kind} names.`)
			if (!names.has(rename.from))
				return invalid(index, 'from', `Unknown ${rename.kind} of the declaration.`)
			const scope = maps.get(key) ?? new Map<RenameKind, Map<string, string>>()
			maps.set(key, scope)
			const map = scope.get(rename.kind) ?? new Map<string, string>()
			scope.set(rename.kind, map)
			if (map.has(rename.from))
				return invalid(index, 'from', `Duplicate rename of this ${rename.kind}.`)
			map.set(rename.from, rename.to)
			const target = JSON.stringify([key, rename.kind, rename.to])
			origin.set(target, [...origin.get(target) ?? [], index])
		})
		for (const [key, scope] of maps) {
			for (const [kind, map] of scope) {
				const counts = new Map<string, number>()
				for (const name of namesFor(models.get(key)!, kind)!) {
					const next = map.get(name) ?? name
					counts.set(next, (counts.get(next) ?? 0) + 1)
				}
				for (const [next, count] of counts) {
					// Original names are distinct, so every collision involves renames to `next`.
					if (count > 1) {
						for (const index of origin.get(JSON.stringify([key, kind, next]))!)
							invalid(index, 'to', `Renamed ${kind} collides with another ${kind} of the declaration.`)
					}
				}
			}
		}
		if (diagnostics.length)
			return failure(diagnostics)

		// The compiled snapshot is structurally valid and bounded by the charged
		// data tree, so the rewrite below is a linear pass charged up front.
		budget.consume(compiled.dataNodes)
		const changes: RenameChange[] = []
		const tables = (model: CompiledModel | undefined): Tables => {
			const scope = model && maps.get(pathKey(model.path))
			return { state: scope?.get('state') ?? none, event: scope?.get('event') ?? none, signal: scope?.get('signal') ?? none, observable: scope?.get('observable') ?? none, member: scope?.get('member') ?? none }
		}
		const name = (map: Names, value: string, at: Path): string => {
			const next = map.get(value) ?? value
			if (next !== value)
				changes.push(Object.freeze({ path: Object.freeze([...at]), before: value, after: next }))
			return next
		}
		/** Rebuilds a record in its original key order with renamed keys and rewritten values. */
		const object = <T, U>(value: Readonly<Record<string, T>>, at: Path, keys: Names, child: (item: T, path: Path) => U): Record<string, U> =>
			Object.fromEntries(Object.entries(value)
				.map(([key, item]) => {
					const next = keys.get(key) ?? key
					if (next !== key)
						changes.push(Object.freeze({ path: Object.freeze([...at, next]), before: key, after: next }))
					return [next, child(item, [...at, next])]
				}))
		/** Rewrites optional string fields of a reference object. */
		const fields = <T extends object>(value: T, at: Path, refs: Readonly<Record<string, Names>>): T =>
			Object.fromEntries(Object.entries(value)
				.map(([key, item]) => [key, typeof item === 'string' && Object.hasOwn(refs, key) ? name(refs[key]!, item, [...at, key]) : item])) as T

		const predicate = (model: CompiledModel, p: TransitionPredicate, at: Path): TransitionPredicate => {
			const own = tables(model)
			switch (p.kind) {
				case 'all':
				case 'any':
					return { ...p, of: p.of.map((child, i) => predicate(model, child, [...at, 'of', String(i)])) }
				case 'not':
					return { ...p, of: predicate(model, p.of, [...at, 'of']) }
				case 'implies':
					return { ...p, if: predicate(model, p.if, [...at, 'if']), then: predicate(model, p.then, [...at, 'then']) }
				case 'signal':
					return fields(p, at, { signal: own.signal })
			}
			// Compiled predicates only select direct members of a composition.
			const selected = p.member === undefined ? own : tables((model as CompiledComposition).members.get(p.member))
			return fields(p, at, { member: own.member, is: selected.state, event: selected.event, name: selected.observable })
		}

		const rewrite = (value: Config, model: CompiledModel, at: Path): Config => {
			const own = tables(model)
			const child = (member: string) => tables((model as CompiledComposition).members.get(member))
			const memberEvent = <T extends MemberEvent>(ref: T, q: Path): T => fields(ref, q, { member: own.member, event: child(ref.member).event })
			const memberSignal = (ref: MemberSignal, q: Path): MemberSignal => fields(ref, q, { member: own.member, signal: child(ref.member).signal })
			// Structural validation guarantees each field below belongs to this model kind.
			const rewriters: Record<string, (item: never, p: Path) => unknown> = {
				observables: (item: Record<string, TransitionPredicate>, p) => object(item, p, own.observable, (o, q) => predicate(model, o, q)),
				assertions: (item: Record<string, Assertion>, p) => object(item, p, none, (a, q) => {
					const result: Record<string, unknown> = fields(a, q, { event: own.event })
					for (const part of ['when', 'assert'] as const) {
						if (part in a)
							result[part] = predicate(model, (a as Record<typeof part, TransitionPredicate>)[part], [...q, part])
					}
					return result
				}),
				initial: (item: string, p) => name(own.state, item, p),
				states: (item: FSMConfig['states'], p) => object(item, p, own.state, (state, q) => state.on === undefined
					? state
					: { ...state, on: object(state.on, [...q, 'on'], own.event, (target, r) => name(own.state, target, r)) }),
				emits: (item: Record<string, object>, p) => object(item, p, own.signal, (selector, q) => model.kind === 'fsm'
					? fields(selector, q, { source: own.state, target: own.state, event: own.event })
					: 'final' in selector ? selector : memberSignal(selector as MemberSignal, q)),
				members: (item: Record<string, string>, p) => object(item, p, own.member, target => target),
				events: (item: Record<string, readonly MemberEvent[]>, p) => object(item, p, own.event, (destinations, q) => destinations.map((d, i) => memberEvent(d, [...q, String(i)]))),
				routes: (item: readonly Route[], p) => item.map((route, i) => ({
					...route,
					from: memberSignal(route.from, [...p, String(i), 'from']),
					to: route.to.map((d, j) => memberEvent(d, [...p, String(i), 'to', String(j)])),
				})),
				finalMembers: (item: readonly string[], p) => item.map((member, i) => name(own.member, member, [...p, String(i)])),
				defs: (item: CompositionConfig['defs'] & object, p) => Object.fromEntries(Object.entries(item)
					.map(([key, def]) => [key, rewrite(def, models.get(pathKey([...p, key]))!, [...p, key])])),
			}
			return Object.fromEntries(Object.entries(value)
				.map(([key, item]) => [key, Object.hasOwn(rewriters, key) ? rewriters[key]!(item as never, [...at, key]) : item])) as Config
		}

		const verified = compileConfig(rewrite(compiled.data, compiled.root, []), budget, limits.maxDataNodes)
		// An injective rename keeps every reference valid; only the shared budget can stop recompilation.
		if (!verified.compiled)
			return failure(verified.diagnostics)
		return Object.freeze({ ok: true, config: verified.data as DeepReadonly<Config>, changes: Object.freeze(changes) })
	}
	catch (error) {
		if (!(error instanceof EngineBudgetExceeded))
			throw error
		return failure([incompleteDiagnostic('VALIDATION_BUDGET_EXCEEDED', [], error.message)])
	}
}
