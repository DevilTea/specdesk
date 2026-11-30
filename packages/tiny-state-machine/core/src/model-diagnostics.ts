export type DiagnosticCode
	= | 'INVALID_DATA'
		| 'INVALID_CONFIG'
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

export interface Diagnostic {
	readonly code: DiagnosticCode
	readonly severity: 'error' | 'incomplete' | 'warning'
	readonly message: string
	readonly path: readonly string[]
}

export function errorDiagnostic(code: DiagnosticCode, path: string[], message: string): Diagnostic {
	return Object.freeze({ code, severity: 'error', path: Object.freeze(path), message })
}

export function incompleteDiagnostic(code: DiagnosticCode, path: string[], message: string): Diagnostic {
	return Object.freeze({ code, severity: 'incomplete', path: Object.freeze(path), message })
}
