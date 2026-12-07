import type { DecisionDiagnostic, DecisionScalarDomain, SourcePath } from './types'

export type DecisionGraphProjection = 'control-flow' | 'decision-dependency' | 'data-dependency'
export interface DecisionGraphVertex {
	path: SourcePath
	kind: 'definition' | 'node' | 'input' | 'output' | 'binding' | 'constraint' | 'assertion'
}
export interface DecisionGraphEdge {
	from: SourcePath
	to: SourcePath
	path: SourcePath
	kind: 'entry' | 'branch' | 'fallback' | 'call' | 'input' | 'binding' | 'result'
}
export interface DecisionInspectionGraphs {
	controlFlow: { vertices: readonly DecisionGraphVertex[], edges: readonly DecisionGraphEdge[] }
	decisionDependency: { vertices: readonly DecisionGraphVertex[], edges: readonly DecisionGraphEdge[] }
	dataDependency: { vertices: readonly DecisionGraphVertex[], edges: readonly DecisionGraphEdge[] }
}
export interface NarrowingObligation {
	path: SourcePath
	field?: string
	actual: DecisionScalarDomain
	expected: DecisionScalarDomain
	kind: 'integrality' | 'enum-membership'
}
export type DecisionInspectionResult
	= | { status: 'structurally-valid', diagnostics: readonly DecisionDiagnostic[], graphs: DecisionInspectionGraphs, obligations: readonly NarrowingObligation[] }
		| { status: 'invalid', diagnostics: readonly DecisionDiagnostic[], graphs?: DecisionInspectionGraphs, obligations?: readonly NarrowingObligation[] }
		| { status: 'incomplete', diagnostics: readonly DecisionDiagnostic[] }
