import type { Counterexample } from './model-definition'
import type { Snapshot } from './model-engine'

export type DiagnosticCode
	= | 'INVALID_DATA'
		| 'INVALID_CONFIG'
		| 'INVALID_ASSERTION'
		| 'INVALID_OBSERVABLE'
		| 'INVALID_ID'
		| 'INVALID_INITIAL'
		| 'INVALID_STATES'
		| 'INVALID_STATE'
		| 'INVALID_STATE_TYPE'
		| 'INVALID_TRANSITIONS'
		| 'INVALID_TRANSITION_TARGET'
		| 'UNKNOWN_INITIAL_STATE'
		| 'UNKNOWN_TRANSITION_TARGET'
		| 'FINAL_STATE_HAS_TRANSITIONS'
		| 'UNKNOWN_DEFINITION'
		| 'DEFINITION_CYCLE'
		| 'UNKNOWN_MEMBER'
		| 'UNKNOWN_EVENT'
		| 'UNKNOWN_SIGNAL'
		| 'UNMATCHED_SIGNAL_FILTER'
		| 'INVALID_FINAL_CONTRACT'
		| 'VALIDATION_BUDGET_EXCEEDED'
		| 'ROUTE_EVENT_UNAVAILABLE'
		| 'INPUT_CONFLICT'
		| 'NONTERMINATING_MACROSTEP'
		| 'DEAD_END_STATE'
		| 'UNREACHABLE_FINAL'
		| 'NEVER_ENABLED_EVENT'
		| 'UNREACHABLE_STATE'
		| 'UNTRIGGERED_ROUTE'
		| 'OPTIONAL_ROUTE_NEVER_DELIVERED'
		| 'UNUSED_DEFINITION'
		| 'INVALID_RENAME'

export interface Diagnostic {
	readonly code: DiagnosticCode
	readonly severity: 'error' | 'incomplete' | 'warning'
	readonly message: string
	readonly path: readonly string[]
	readonly counterexample?: Counterexample
	readonly snapshot?: Snapshot
}

export function errorDiagnostic(code: DiagnosticCode, path: string[], message: string): Diagnostic {
	return Object.freeze({ code, severity: 'error', path: Object.freeze(path), message })
}

export function incompleteDiagnostic(code: DiagnosticCode, path: string[], message: string): Diagnostic {
	return Object.freeze({ code, severity: 'incomplete', path: Object.freeze(path), message })
}
