/** Pure-data configuration shared by JSON and TypeScript consumers. */
export type Config = FSMConfig | CompositionConfig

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
	readonly defs?: Readonly<Record<string, Config>>
	readonly members: Readonly<Record<string, string>>
	readonly events?: Readonly<Record<string, readonly MemberEvent[]>>
	readonly routes?: readonly Route[]
	readonly emits?: Readonly<Record<string, MemberSignal | { readonly final: true }>>
	readonly finalMembers?: readonly string[]
	readonly initial?: never
	readonly states?: never
	readonly [key: string]: unknown
}
