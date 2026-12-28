import type { ExpressionBoundaryInputs, ExpressionBoundaryInputsResult, ExpressionBoundaryOptions, ExpressionBoundaryPoint, ExpressionBranchesResult, ExpressionCheckResult, ExpressionClaim, ExpressionDefinition, ExpressionEvaluationResult, ExpressionFollowUpClaim, ExpressionFollowUpEvaluation, ExpressionMonotonicityResult, ExpressionMutantAssessment, ExpressionMutants, ExpressionMutantVector, ExpressionProofResult, ExpressionPropertyEvaluation, ExpressionRangesResult, ExpressionSampleResult, ExpressionUncertainEvaluation, ExpressionUncertainFollowUp, ExpressionUncertainInputs, ExpressionUncertainPropertyEvaluation, ValidatedExpressionDefinition } from 'bedrock/expression'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, compileExpressionEvaluation, compileExpressionProperty, compileUncertainExpressionEvaluation, compileUncertainExpressionFollowUp, compileUncertainExpressionProperty, defineExpression, evaluateExpression, evaluateExpressionFollowUp, evaluateExpressionProperty, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionDependencies, proveExpression, sampleExpression, UNKNOWN_VALUE } from 'bedrock/expression'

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
	const repeated: ExpressionEvaluationResult = compileExpressionEvaluation(handle, { formulas: ['doubled'] })({ price: '10' })
	void repeated
	// @ts-expect-error A compiled evaluation does not record the comparisons.
	void compileExpressionEvaluation(handle, { comparisons: true })
	void compileExpressionProperty(handle, 'steady')
	const unsure: ExpressionUncertainInputs = { price: UNKNOWN_VALUE }
	const uncertain: ExpressionUncertainEvaluation = compileUncertainExpressionEvaluation(handle)(unsure)
	const next: ExpressionUncertainFollowUp = compileUncertainExpressionFollowUp(handle, 'step')(unsure)
	if (next.success && next.nouns.price?.status === 'outside')
		void next.nouns.price.diagnostic
	if (uncertain.success && uncertain.formulas.doubled?.status === 'failed')
		void uncertain.formulas.doubled.diagnostic
	const moved: ExpressionUncertainPropertyEvaluation = compileUncertainExpressionProperty(handle, 'steady')(unsure)
	if (moved.success && moved.outcome === 'unknown')
		void moved.followUp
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
	const property: ExpressionPropertyEvaluation = evaluateExpressionProperty(handle, 'steady', { price: '10' })
	if (property.success && property.outcome === 'discarded')
		void property.diagnostic
	const asked: ExpressionFollowUpClaim = { kind: 'fits', property: 'steady' }
	const followUp: ExpressionFollowUpEvaluation = evaluateExpressionFollowUp(handle, asked, { price: '10' })
	if (followUp.success && followUp.outcome === 'violated')
		void followUp.diagnostic
	const sampled: ExpressionSampleResult = sampleExpression(handle, { kind: 'property', property: 'steady' }, { seed: 'a', samples: 10, shrinkSteps: 5, thresholds: ['100'] })
	if (sampled.status === 'counterexample')
		void [sampled.inputs, sampled.minimal, sampled.counts.checked]
	const both: ExpressionCheckResult = checkExpression(handle, claim, { samples: 10, limits: { maxNodes: 100 } })
	if (both.status === 'sampled')
		void both.proof.reason
	const branches: ExpressionBranchesResult = analyzeExpressionBranches(handle, { samples: 10 })
	if (branches.success && branches.branches[0]?.status === 'reached')
		void branches.branches[0].inputs
	const point: ExpressionBoundaryPoint = { path: ['predicates', 'positive', 'predicate'], step: 0 }
	const boundaryOptions: ExpressionBoundaryOptions = { samples: 10, shrinkSteps: 5 }
	const boundary: ExpressionBoundaryInputsResult = findExpressionBoundaryInputs(handle, [point], boundaryOptions)
	const on: ExpressionBoundaryInputs | undefined = boundary.success ? boundary.points[0] : undefined
	if (on?.status === 'found')
		void [on.inputs, on.minimal, on.found]
	// @ts-expect-error A switch point is one grid step below, on, or one grid step above the threshold.
	void findExpressionBoundaryInputs(handle, [{ path: ['predicates', 'positive', 'predicate'], step: 2 }])
	const monotonic: ExpressionMonotonicityResult = analyzeExpressionMonotonicity(handle)
	if (monotonic.success)
		void monotonic.monotonic[0]?.direction
	const generated: ExpressionMutants = generateExpressionMutants(handle, { limit: 10 })
	if (generated.success)
		void defineExpression(generated.mutants[0]?.definition)
	const vectors: ExpressionMutantVector[] = [{ inputs: { price: '10' }, formulas: { doubled: '20' } }]
	const assessed: ExpressionMutantAssessment = assessExpressionMutants(handle, vectors, { limit: 10, samples: 10, limits: { maxNodes: 100 } })
	if (assessed.success && assessed.results[0]?.verdict === 'survived')
		void [assessed.results[0].witness.inputs, assessed.results[0].mutant.path]
	// @ts-expect-error A test vector needs inputs.
	void assessExpressionMutants(handle, [{ formulas: { doubled: '20' } }])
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
// 識別欄位、ref 和沿 ref 讀（D467）。
const withRefs = {
	nouns: {
		views: { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: { type: 'integer' } } } },
		widgets: { type: { type: 'list', fields: { view: { type: 'ref', list: 'views' } } } },
	},
	predicates: { pointed: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'gt', args: [{ field: 'view', follow: ['id'] }, { literal: { type: 'integer', value: '0' } }] } } } },
	formulas: { counted: { type: { type: 'integer' }, expression: { op: 'count', list: 'widgets' } } },
} satisfies ExpressionDefinition
void withRefs
// @ts-expect-error A ref is a field of a list, not a noun on its own.
const topRef: ExpressionDefinition = { nouns: { view: { type: { type: 'ref', list: 'views' } } } }
void topRef
