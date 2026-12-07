import type { DecisionDiagnostic, DecisionLiteral, DecisionPredicate, SourcePath } from './types'

export interface DecisionRecordValue {
	readonly type: 'record'
	readonly fields: Readonly<Record<string, DecisionLiteral>>
}
export type DecisionValue = DecisionLiteral | DecisionRecordValue
export type DecisionInputs = Readonly<Record<string, DecisionLiteral>>
export interface DecisionAnalysisTarget {
	readonly path: SourcePath
	readonly invocationPath: readonly SourcePath[]
}
export type DecisionEvaluationResult
	= | { success: true, output: DecisionValue, terminal: DecisionAnalysisTarget }
		| { success: false, diagnostics: readonly DecisionDiagnostic[] }
export type DecisionTraceEvent = DecisionAnalysisTarget & (
	| { kind: 'invocation-start' }
	| { kind: 'invocation-end', success: boolean }
	| { kind: 'input-checked', success: boolean }
	| { kind: 'node-entered' }
	| { kind: 'predicate-evaluated', operator: DecisionPredicate['op'], value: boolean }
	| { kind: 'branch-selected', target: SourcePath }
	| { kind: 'binding-evaluated' | 'binding-reused', binding: SourcePath, value: DecisionValue }
	| { kind: 'result-produced', value: DecisionValue }
)
export interface DecisionTraceResult {
	result: DecisionEvaluationResult
	events: readonly DecisionTraceEvent[]
	status: 'complete' | 'incomplete'
}
