/** JSON 和 TypeScript 使用端共用的純資料設定。 */
export type LifecycleConfig = FSMConfig | CompositionConfig

export type FSMStateConfig
	= | { readonly type?: never, readonly on?: Readonly<Record<string, string>>, readonly [key: string]: unknown }
		| { readonly type: 'final', readonly on?: Readonly<Record<string, never>>, readonly [key: string]: unknown }

export interface FSMTransitionFilter {
	readonly source?: string
	readonly event?: string
	readonly target?: string
}

export interface FSMConfig {
	readonly kind: 'fsm'
	readonly id: string
	readonly assertions?: Readonly<Record<string, LifecycleAssertion>>
	readonly observables?: Readonly<Record<string, SnapshotPredicate>>
	readonly initial: string
	readonly states: Readonly<Record<string, FSMStateConfig>>
	readonly emits?: Readonly<Record<string, FSMTransitionFilter>>
	readonly defs?: never
	readonly members?: never
	readonly events?: never
	readonly routes?: never
	readonly finalMembers?: never
	readonly [key: string]: unknown
}

export interface MemberEvent {
	readonly member: string
	readonly event: string
}

export interface MemberSignal {
	readonly member: string
	readonly signal: string
}

export interface Route {
	readonly from: MemberSignal
	readonly to: readonly (MemberEvent & { readonly optional?: boolean })[]
}

export interface CompositionConfig {
	readonly kind: 'composition'
	readonly id: string
	readonly assertions?: Readonly<Record<string, LifecycleAssertion>>
	readonly observables?: Readonly<Record<string, SnapshotPredicate>>
	readonly defs?: Readonly<Record<string, LifecycleConfig>>
	readonly members: Readonly<Record<string, string>>
	readonly events?: Readonly<Record<string, readonly MemberEvent[]>>
	readonly routes?: readonly Route[]
	readonly emits?: Readonly<Record<string, MemberSignal | { readonly final: true }>>
	readonly finalMembers?: readonly string[]
	readonly initial?: never
	readonly states?: never
	readonly [key: string]: unknown
}

/** 快照的觀察以宣告本身或一個直接成員為準。 */
type SnapshotAtom
	= | { readonly kind: 'state', readonly member?: string, readonly is: string }
		| { readonly kind: 'final' | 'deadEnd', readonly member?: string }
		| { readonly kind: 'enabled', readonly member?: string, readonly event: string }
		| { readonly kind: 'observable', readonly member?: string, readonly name: string }

interface PredicateGroup<P> {
	readonly kind: 'all' | 'any'
	readonly of: readonly P[]
}
interface PredicateNot<P> {
	readonly kind: 'not'
	readonly of: P
}
interface PredicateImplication<P> {
	readonly kind: 'implies'
	readonly if: P
	readonly then: P
}

export type SnapshotPredicate = SnapshotAtom | PredicateGroup<SnapshotPredicate> | PredicateNot<SnapshotPredicate> | PredicateImplication<SnapshotPredicate>
export type TransitionPredicate
	= | SnapshotAtom
		| { readonly kind: 'signal', readonly signal: string, readonly count?: number }
		| { readonly kind: 'unchanged', readonly member?: string }
		| PredicateGroup<TransitionPredicate>
		| PredicateNot<TransitionPredicate>
		| PredicateImplication<TransitionPredicate>

/** 宣告式的義務，絕對不是 runtime 的 guard。key 只在宣告內有效。 */
export type LifecycleAssertion
	= | { readonly kind: 'invariant', readonly when?: SnapshotPredicate, readonly assert: SnapshotPredicate }
		| { readonly kind: 'transition', readonly event?: string, readonly when?: SnapshotPredicate, readonly assert: TransitionPredicate }
		| { readonly kind: 'reachability', readonly assert: SnapshotPredicate }
		| { readonly kind: 'recoverability', readonly when?: SnapshotPredicate, readonly assert: SnapshotPredicate, readonly within?: number }
		| { readonly kind: 'response', readonly when?: SnapshotPredicate, readonly assert: SnapshotPredicate, readonly within: number }
