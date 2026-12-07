import type { FSMConfig, LifecycleConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import type { LifecycleSnapshot, MicrostepTrace } from './model-engine'

type ConfigOf<T> = T extends ValidLifecycleDefinition<infer C> ? C : T extends LifecycleConfig ? T : never
type TextKeys<T> = T extends unknown ? `${Extract<keyof T, string | number>}` : never
type TextMap<T> = { readonly [K in keyof T as K extends string | number ? `${K}` : never]: T[K] }
type Field<T, K extends PropertyKey> = T extends unknown ? K extends keyof T ? T[K] : never : never
type KeysOfMap<T, K extends PropertyKey> = [NonNullable<Field<T, K>>] extends [never] ? never : TextKeys<NonNullable<Field<T, K>>>

type Scope = readonly object[]
type RequiredKeys<T> = { [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K }[keyof T]
type UnknownNode = string | LifecycleSnapshot
type StateKey<C extends FSMConfig> = TextKeys<C['states']>

// A lookup returns the definition together with the scope at its declaration
// site. Dropping the preceding scopes prevents dynamic/use-site shadowing.
type Resolve<K extends string, Env extends Scope>
	= Env extends readonly [infer Local extends object, ...infer Outer extends Scope]
		? string extends K ? [LifecycleConfig, Scope]
			: string extends keyof Local ? [LifecycleConfig, Scope]
				: K extends keyof Local ? K extends RequiredKeys<Local> ? [Extract<Local[K], LifecycleConfig>, Env] : [LifecycleConfig, Scope]
					: Resolve<K, Outer>
		: [LifecycleConfig, Scope]

type LocalScope<C> = C extends { readonly defs: infer D }
	? TextMap<D>
	: [NonNullable<Field<C, 'defs'>>] extends [never] ? Record<never, never>
			: Readonly<Record<string, LifecycleConfig>>

type ResolveNode<K, Env extends Scope, Depth extends readonly unknown[]> = K extends string
	? Resolve<K, Env> extends [infer C, infer DeclarationEnv extends Scope]
		? [C] extends [never] ? UnknownNode : NodeState<C, DeclarationEnv, Depth>
		: UnknownNode
	: UnknownNode

// A bounded type expansion is deliberately independent of runtime validation.
// Broad maps / unresolved references / cycles fall back to a recursive value
// type, not any or an invented precise state. Runtime still validates all refs.
type NodeState<C, Env extends Scope, Depth extends readonly unknown[]>
	= Depth['length'] extends 12 ? UnknownNode
		: C extends FSMConfig ? StateKey<C>
			: C extends { readonly kind: 'composition', readonly members: infer M }
				? string extends keyof M ? LifecycleSnapshot
					: { readonly [K in keyof TextMap<M>]: ResolveNode<TextMap<M>[K], readonly [LocalScope<C>, ...Env], readonly [...Depth, 0]> }
				: UnknownNode

type RootFSMState<I extends string, S> = I extends unknown ? { readonly [K in I]: S } : never

type RootState<C> = C extends FSMConfig
	? RootFSMState<C['id'], StateKey<C>>
	: C extends { readonly kind: 'composition' } ? Extract<NodeState<C, [], []>, LifecycleSnapshot>
		: LifecycleSnapshot

export type StateOf<T> = RootState<ConfigOf<T>>

type StateEvents<S> = S extends { readonly type: 'final' } ? never
	: S extends { readonly on?: infer On } ? TextKeys<NonNullable<On>> : never

type FSMEvent<C extends FSMConfig, K extends StateKey<C> = StateKey<C>> = K extends StateKey<C> ? StateEvents<Field<TextMap<C['states']>, K>> : never
type ConfigEvent<C> = C extends FSMConfig ? FSMEvent<C> : C extends { readonly kind: 'composition' } ? KeysOfMap<C, 'events'> : never

export type EventOf<T> = ConfigEvent<ConfigOf<T>>
export type ObservableOf<T> = ConfigOf<T> extends infer C ? C extends LifecycleConfig ? KeysOfMap<C, 'observables'> : never : never
type ObservableValues<O> = O extends object
	? string extends TextKeys<O> ? Readonly<Partial<Record<string, boolean>>> : { readonly [K in keyof O as K extends string | number ? `${K}` : never]: boolean }
	: Readonly<Record<never, never>>
type ObservableMap<C> = C extends { readonly observables: infer O }
	? ObservableValues<O>
	: Readonly<Partial<Record<KeysOfMap<C, 'observables'>, boolean>>>
export type ObservablesOf<T> = ObservableMap<ConfigOf<T>>
export type SignalOf<T> = ConfigOf<T> extends infer C ? C extends LifecycleConfig ? KeysOfMap<C, 'emits'> : never : never
export type StateKeyOf<T> = ConfigOf<T> extends infer C ? C extends FSMConfig ? StateKey<C> : never : never

interface RawEdge { readonly source: string, readonly event: string, readonly target: string }

type EdgesAt<S extends string, V> = V extends { readonly type: 'final' } ? never
	: V extends { readonly on?: infer On }
		? { [E in TextKeys<NonNullable<On>>]: { readonly source: S, readonly event: E, readonly target: Extract<Field<TextMap<NonNullable<On>>, E>, string> } }[TextKeys<NonNullable<On>>]
		: never

type DeclaredEdges<C extends FSMConfig> = {
	[K in StateKey<C>]: EdgesAt<K, Field<TextMap<C['states']>, K>>
}[StateKey<C>]

export type DeclaredTransitionOf<T> = ConfigOf<T> extends infer C
	? C extends FSMConfig ? string extends StateKey<C> ? RawEdge : DeclaredEdges<C> : never
	: never

type DeepPartial<T> = T extends string ? T : T extends object ? { readonly [K in keyof T]?: DeepPartial<T[K]> } : T

export interface TransitionFilter<T> {
	readonly source?: DeepPartial<StateOf<T>>
	readonly event?: EventOf<T>
	readonly target?: DeepPartial<StateOf<T>>
}

type RequiredField<F, K extends PropertyKey, Fallback> = F extends Record<K, infer V> ? V : Fallback

// Only required filter fields can narrow a handler: an optional property may
// be absent at registration. Each declared FSM edge is checked separately.
type NarrowEdge<C extends FSMConfig, F, E = DeclaredEdges<C>> = E extends RawEdge
	? {
			readonly source: E['source'] & RequiredField<TextMap<RequiredField<F, 'source', Record<never, never>>>, C['id'], string>
			readonly event: E['event'] & RequiredField<F, 'event', string>
			readonly target: E['target'] & StateKey<C> & RequiredField<TextMap<RequiredField<F, 'target', Record<never, never>>>, C['id'], string>
		} extends infer N extends RawEdge
			? [N['source']] extends [never] ? never
					: [N['event']] extends [never] ? never
							: [N['target']] extends [never] ? never : N
			: never
	: never

type RenderEdgeForId<I extends string, E extends RawEdge> = I extends unknown
	? { readonly source: RootFSMState<I, E['source']>, readonly event: E['event'], readonly target: RootFSMState<I, E['target']> }
	: never

type RenderEdge<C extends FSMConfig, E> = E extends RawEdge ? RenderEdgeForId<C['id'], E> : never

type NarrowSnapshot<S, F> = S extends string ? S & F
	: S extends object ? { readonly [K in keyof S]: K extends RequiredKeys<TextMap<F>> ? NarrowSnapshot<S[K], Field<TextMap<F>, K>> : S[K] }
		: S

interface GeneralTransition<C, F> {
	readonly source: NarrowSnapshot<RootState<C>, RequiredField<F, 'source', Record<never, never>>>
	readonly event: ConfigEvent<C> & RequiredField<F, 'event', string>
	readonly target: NarrowSnapshot<RootState<C>, RequiredField<F, 'target', Record<never, never>>>
}

type TransitionFor<C, F> = C extends FSMConfig
	? string extends C['id'] | StateKey<C> ? GeneralTransition<C, F> : RenderEdge<C, NarrowEdge<C, F>>
	: GeneralTransition<C, F>

export type TransitionOf<T, F = Record<never, never>> = TransitionFor<ConfigOf<T>, F>

export interface TransitionResultOf<T, F = Record<never, never>> {
	readonly transition: TransitionOf<T, F>
	readonly signals: readonly SignalOf<T>[]
	readonly trace: readonly MicrostepTrace[]
}

type DefiniteFinal<C extends FSMConfig> = {
	[K in StateKey<C>]: Field<TextMap<C['states']>, K> extends { readonly type: 'final' } ? K : never
}[StateKey<C>]

type PossibleFinal<C extends FSMConfig> = {
	[K in StateKey<C>]: 'final' extends Field<Field<TextMap<C['states']>, K>, 'type'> ? K : never
}[StateKey<C>]

type FSMTarget<C extends FSMConfig, F> = NarrowEdge<C, F>['target']

type SendFor<C, F> = C extends FSMConfig
	? string extends C['id'] | StateKey<C> ? ((event: ConfigEvent<C>) => void) | null
		: [FSMTarget<C, F>] extends [DefiniteFinal<C>] ? null
				: ((event: FSMEvent<C, FSMTarget<C, F> & StateKey<C>>) => void)
					| (Extract<FSMTarget<C, F>, PossibleFinal<C>> extends never ? never : null)
	: ((event: ConfigEvent<C>) => void) | null

export type PayloadSend<T, F = Record<never, never>> = SendFor<ConfigOf<T>, F>

// For literal FSMs reject statically impossible edge combinations. Widened
// definitions and compositions are not subjected to type-level reachability.
type UnknownKeys<S, F, Depth extends readonly unknown[] = []> = Depth['length'] extends 12 ? never
	: F extends object ? {
		[K in keyof TextMap<F>]-?: K extends TextKeys<Extract<S, object>>
			? UnknownKeys<Field<TextMap<Extract<S, object>>, K>, TextMap<F>[K], readonly [...Depth, 0]>
			: K
	}[keyof TextMap<F>] | Extract<keyof F, symbol> : never

type FilterShape<T, F> = Exclude<keyof F, keyof TransitionFilter<T>>
	| UnknownKeys<StateOf<T>, Field<F, 'source'>>
	| UnknownKeys<StateOf<T>, Field<F, 'target'>>

export type PossibleFilter<T, F> = [FilterShape<T, F>] extends [never]
	? ConfigOf<T> extends infer C
		? C extends FSMConfig
			? string extends C['id'] | StateKey<C> ? unknown
				: keyof F extends never ? unknown : [NarrowEdge<C, F>] extends [never] ? never : unknown
			: unknown
		: unknown
	: never
