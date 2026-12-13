import type { ExpressionClaim, ExpressionDefinition, ExpressionEvaluationResult, ExpressionProofResult, ExpressionRangesResult, ValidatedExpressionDefinition } from 'bedrock/expression'
import { analyzeExpressionRanges, defineExpression, evaluateExpression, getExpressionDependencies, proveExpression } from 'bedrock/expression'

const definition = {
	nouns: { price: { type: { type: 'money', currency: 'TWD', scale: 0 } } },
	formulas: { doubled: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'mul', args: [{ noun: 'price' }, { literal: { type: 'integer', value: '2' } }] } } },
} satisfies ExpressionDefinition
const checked = defineExpression(definition)
if (checked.valid) {
	const handle: ValidatedExpressionDefinition = checked.data
	// @ts-expect-error A validated snapshot cannot be mutated.
	handle.definition.nouns = {}
	const result: ExpressionEvaluationResult = evaluateExpression(handle, { price: '10' }, { formulas: ['doubled'] })
	void result
	void getExpressionDependencies(handle)
	void proveExpression(handle, 'doubled')
	const claim: ExpressionClaim = { kind: 'range', formula: 'doubled', assume: 'positive' }
	const proof: ExpressionProofResult = proveExpression(handle, claim, { limits: { maxNodes: 100 } })
	if (proof.status === 'counterexample')
		void proof.inputs
	if (proof.status === 'incomplete')
		void proof.reason
	const ranges: ExpressionRangesResult = analyzeExpressionRanges(handle)
	void ranges
	// @ts-expect-error Unknown claim kinds are rejected by the types.
	void proveExpression(handle, { kind: 'sometimes', predicate: 'positive' })
	// @ts-expect-error A range claim names a formula.
	void proveExpression(handle, { kind: 'range', predicate: 'positive' })
}
// @ts-expect-error Raw definitions must not be evaluated.
evaluateExpression(definition, {})
// @ts-expect-error Creating a structurally identical handle is forbidden.
const forged: ValidatedExpressionDefinition = { definition }
void forged
const withUnits = { nouns: { weight: { type: { type: 'decimal', scale: 3, unit: { kg: 1 } } } } } satisfies ExpressionDefinition
void withUnits
// @ts-expect-error Units belong to numeric types only.
const flagWithUnit: ExpressionDefinition = { nouns: { flag: { type: { type: 'boolean', unit: { kg: 1 } } } } }
void flagWithUnit
// @ts-expect-error Unknown rounding modes are rejected by the types.
const bad: ExpressionDefinition = { nouns: {}, formulas: { f: { type: { type: 'integer' }, expression: { op: 'round', arg: { literal: { type: 'integer', value: '1' } }, scale: 0, rounding: 'sideways' } } } }
void bad
