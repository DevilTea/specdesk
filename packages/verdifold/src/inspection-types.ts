import type { Diagnostic, ScalarDomain, SourcePath } from './types'

export type GraphProjection = 'control-flow' | 'decision-dependency' | 'data-dependency'
export interface GraphVertex {
	path: SourcePath
	kind: 'definition' | 'node' | 'input' | 'output' | 'binding' | 'constraint' | 'assertion'
}
export interface GraphEdge {
	from: SourcePath
	to: SourcePath
	path: SourcePath
	kind: 'entry' | 'branch' | 'fallback' | 'call' | 'input' | 'binding' | 'result'
}
export interface InspectionGraphs {
	controlFlow: { vertices: readonly GraphVertex[], edges: readonly GraphEdge[] }
	decisionDependency: { vertices: readonly GraphVertex[], edges: readonly GraphEdge[] }
	dataDependency: { vertices: readonly GraphVertex[], edges: readonly GraphEdge[] }
}
export interface NarrowingObligation {
	path: SourcePath
	field?: string
	actual: ScalarDomain
	expected: ScalarDomain
	kind: 'integrality' | 'enum-membership'
}
export type InspectionResult
	= | { status: 'structurally-valid', diagnostics: readonly Diagnostic[], graphs: InspectionGraphs, obligations: readonly NarrowingObligation[] }
		| { status: 'invalid', diagnostics: readonly Diagnostic[], graphs?: InspectionGraphs, obligations?: readonly NarrowingObligation[] }
		| { status: 'incomplete', diagnostics: readonly Diagnostic[] }
