// 序列化 definition 的 wire 型別。語意上的合法性由之後的里程碑確立。
import type { DiagnosticBase } from '../core/diagnostic'
import type { SourcePath } from '../core/types'

export type { SourcePath } from '../core/types'
/** decision 產生的 diagnostic code（D311：值不加 namespace，型別收窄成這個聯集）。 */
export type DecisionDiagnosticCode
	= | 'ANALYSIS_INCOMPLETE'
		| 'ARGUMENT_MISSING'
		| 'ARGUMENT_UNEXPECTED'
		| 'BINDING_CYCLE'
		| 'BINDING_NOT_FOUND'
		| 'COMPARISON_INPUT_DOMAIN'
		| 'COMPARISON_LIMIT'
		| 'COMPARISON_MISMATCH'
		| 'COMPARISON_OUTPUT_DOMAIN'
		| 'CONTROL_FLOW_CYCLE'
		| 'DECISION_CYCLE'
		| 'DECISION_NOT_FOUND'
		| 'DECISION_NOT_TOTAL'
		| 'DEFINITION_NOT_VALIDATED'
		| 'FIELD_NOT_FOUND'
		| 'FIELD_OF_SCALAR'
		| 'INPUT_CONSTRAINT'
		| 'INPUT_CONTRACT_UNDEFINED'
		| 'INPUT_DOMAIN'
		| 'INPUT_DOMAIN_EMPTY'
		| 'INPUT_INSPECTION_LIMIT'
		| 'INPUT_INVALID'
		| 'INPUT_NOT_FOUND'
		| 'INSPECTION_LIMIT'
		| 'JSON_INVALID'
		| 'NODE_NOT_FOUND'
		| 'OUTPUT_DOMAIN'
		| 'PATH_LIMIT'
		| 'PREDICATE_TYPE_INCOMPATIBLE'
		| 'QUERY_INVALID'
		| 'RECORD_FIELD_MISSING'
		| 'RECORD_FIELD_UNEXPECTED'
		| 'RECORD_NESTED'
		| 'RESULT_OUTSIDE_ASSERTION'
		| 'SCHEMA_INVALID'
		| 'TYPE_INCOMPATIBLE'
		| 'VERIFICATION_LIMIT'
		| 'VERIFICATION_MISMATCH'
export interface DecisionDiagnostic extends DiagnosticBase<DecisionDiagnosticCode, 'error' | 'warning' | 'info'> {
	code: DecisionDiagnosticCode
	severity: 'error' | 'warning' | 'info'
	path: SourcePath
	message: string
	related?: readonly SourcePath[]
	details?: Readonly<Record<string, unknown>>
}
export interface IntegerLiteral { type: 'integer', value: string }
export interface NumberLiteral { type: 'number', value: string }
export type DecisionNumericLiteral = IntegerLiteral | NumberLiteral
export type DecisionLiteral = DecisionNumericLiteral | { type: 'boolean', value: boolean } | { type: 'enum', value: string }
export type DecisionScalarDomain
	= | { type: 'boolean' | 'integer' | 'number' }
		| { type: 'enum', values: readonly string[] }
export type DecisionOutputDomain = DecisionScalarDomain | { type: 'record', fields: Readonly<Record<string, DecisionScalarDomain>> }
export type DecisionExpression
	= | DecisionLiteral
		| { input: string }
		| { binding: string }
		| { op: 'call', decision: string, args: Readonly<Record<string, DecisionExpression>> }
		| { record: Readonly<Record<string, DecisionExpression>> }
		| { field: string, of: DecisionExpression }
		| { result: true }
export type ComparisonOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
export type DecisionPredicate
	= | { op: ComparisonOperator, args: readonly [DecisionExpression, DecisionExpression] }
		| { op: 'in', args: readonly [DecisionExpression, readonly DecisionExpression[]] }
		| { op: 'all' | 'any', args: readonly DecisionPredicate[] }
		| { op: 'not', args: readonly [DecisionPredicate] }
export interface BranchCase {
	condition: DecisionPredicate
	then: string
}
export type DecisionNode
	= | { kind: 'branch', cases: readonly BranchCase[], fallback: string }
		| { kind: 'result', value: DecisionExpression }
export interface DecisionAssertion {
	kind: 'forall' | 'exists'
	when?: DecisionPredicate
	assert: DecisionPredicate
}
export interface DecisionDefinition {
	inputs: Readonly<Record<string, DecisionScalarDomain>>
	constraints?: readonly DecisionPredicate[]
	output: DecisionOutputDomain
	defs?: Readonly<Record<string, DecisionDefinition>>
	bindings?: Readonly<Record<string, DecisionExpression>>
	entry: string
	nodes: Readonly<Record<string, DecisionNode>>
	assertions?: Readonly<Record<string, DecisionAssertion>>
}
