import type { Diagnostic, Literal, Predicate, SourcePath } from './types'

export interface RecordValue {
	readonly type: 'record'
	readonly fields: Readonly<Record<string, Literal>>
}
export type RuntimeValue = Literal | RecordValue
export type RuntimeInputs = Readonly<Record<string, Literal>>
export interface AnalysisTarget {
	readonly path: SourcePath
	readonly invocationPath: readonly SourcePath[]
}
export type EvaluationResult
	= | { success: true, output: RuntimeValue, terminal: AnalysisTarget }
		| { success: false, diagnostics: readonly Diagnostic[] }
export type TraceEvent = AnalysisTarget & (
	| { kind: 'invocation-start' }
	| { kind: 'invocation-end', success: boolean }
	| { kind: 'input-checked', success: boolean }
	| { kind: 'node-entered' }
	| { kind: 'predicate-evaluated', operator: Predicate['op'], value: boolean }
	| { kind: 'branch-selected', target: SourcePath }
	| { kind: 'binding-evaluated' | 'binding-reused', binding: SourcePath, value: RuntimeValue }
	| { kind: 'result-produced', value: RuntimeValue }
)
export interface TraceResult {
	result: EvaluationResult
	events: readonly TraceEvent[]
	status: 'complete' | 'incomplete'
}
