// Serialized definition wire types. Semantic validity is established by later milestones.
export type SourcePath = readonly (string | number)[]
export interface Diagnostic {
	code: string
	severity: 'error' | 'warning' | 'info'
	path: SourcePath
	message: string
	related?: readonly SourcePath[]
	details?: Readonly<Record<string, unknown>>
}
export interface IntegerLiteral { type: 'integer', value: string }
export interface NumberLiteral { type: 'number', value: string }
export type NumericLiteral = IntegerLiteral | NumberLiteral
export type Literal = NumericLiteral | { type: 'boolean', value: boolean } | { type: 'enum', value: string }
export type ScalarDomain
	= | { type: 'boolean' | 'integer' | 'number' }
		| { type: 'enum', values: readonly string[] }
export type OutputDomain = ScalarDomain | { type: 'record', fields: Readonly<Record<string, ScalarDomain>> }
export type Expression
	= | Literal
		| { input: string }
		| { binding: string }
		| { op: 'call', decision: string, args: Readonly<Record<string, Expression>> }
		| { record: Readonly<Record<string, Expression>> }
		| { field: string, of: Expression }
		| { result: true }
export type ComparisonOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
export type Predicate
	= | { op: ComparisonOperator, args: readonly [Expression, Expression] }
		| { op: 'in', args: readonly [Expression, readonly Expression[]] }
		| { op: 'all' | 'any', args: readonly Predicate[] }
		| { op: 'not', args: readonly [Predicate] }
export interface BranchCase {
	condition: Predicate
	then: string
}
export type Node
	= | { kind: 'branch', cases: readonly BranchCase[], fallback: string }
		| { kind: 'result', value: Expression }
export interface Assertion {
	kind: 'forall' | 'exists'
	when?: Predicate
	assert: Predicate
}
export interface Definition {
	inputs: Readonly<Record<string, ScalarDomain>>
	constraints?: readonly Predicate[]
	output: OutputDomain
	defs?: Readonly<Record<string, Definition>>
	bindings?: Readonly<Record<string, Expression>>
	entry: string
	nodes: Readonly<Record<string, Node>>
	assertions?: Readonly<Record<string, Assertion>>
}
