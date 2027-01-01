export { canonicalDecimal as canonicalExpressionDecimal } from '../core/lattice'
// bedrock/expression：有型別的名詞、Formula 和 Predicate（D306、D307、D310）。wire format 見 docs/expression/wire-format.md。
export type { UnitParseResult as ExpressionUnitParseResult } from '../core/unit'
export { formatUnit as formatExpressionUnit, parseUnit as normalizeExpressionUnit } from '../core/unit'
export type { ExpressionBoundaryInputs, ExpressionBoundaryInputsResult, ExpressionBoundaryOptions, ExpressionBoundaryPoint } from './boundaries'
export { findExpressionBoundaryInputs } from './boundaries'
export type { ExpressionBounded } from './bounded-proof'
export type { ExpressionBranch, ExpressionBranchesResult, ExpressionBranchOptions } from './branches'
export { analyzeExpressionBranches } from './branches'
export type { DefineExpressionResult, ValidatedExpressionDefinition } from './definition'
export { defineExpression, getExpressionComparisons, getExpressionDependencies } from './definition'
export type { ExpressionMonotonicity, ExpressionMonotonicityResult } from './monotonicity'
export type { ExpressionExpectedRecord, ExpressionExpectedValue, ExpressionMutant, ExpressionMutantAssessment, ExpressionMutantChange, ExpressionMutantOptions, ExpressionMutants, ExpressionMutantVector, ExpressionMutantVerdict, ExpressionMutantWitness, ExpressionValueRelation } from './mutants'
export { assessExpressionMutants, compareExpressionValue, DEFAULT_EXPRESSION_MUTANT_LIMIT, generateExpressionMutants } from './mutants'
export type { ExpressionPatternDescription, ExpressionTextFormat, ExpressionTextShare } from './pattern'
export { countExpressionPatternTexts, describeExpressionPattern, matchesPattern as matchesExpressionPattern, shareExpressionTexts } from './pattern'
export type { ExpressionClaim, ExpressionProofIncompleteReason, ExpressionProofLimits, ExpressionProofMethod, ExpressionProofResult, ExpressionRangesResult, ExpressionValueRange } from './proof'
export { DEFAULT_EXPRESSION_PROOF_LIMITS } from './proof'
export type { ExpressionCompiledRequest, ExpressionCompileOptions } from './recorded'
export { analyzeExpressionMonotonicity, analyzeExpressionRanges, checkExpression, compileExpressionEvaluation, compileExpressionProperty, compileUncertainExpressionEvaluation, compileUncertainExpressionFollowUp, compileUncertainExpressionProperty, evaluateExpression, evaluateExpressionFollowUp, evaluateExpressionProperty, proveExpression, sampleExpression } from './recorded'
export type { ExpressionCheckResult, ExpressionSampleCounts, ExpressionSampleResult, ExpressionSamplingOptions } from './sampling'
export { DEFAULT_EXPRESSION_SAMPLING, MIN_CHECKED_SAMPLES } from './sampling'
export type { ExpressionJsonSchema, ExpressionValueSchemaResult } from './schema'
export { expressionValueSchema } from './schema'
export type { ExpressionShapeKind, ExpressionShapeResult } from './shape'
export { checkExpressionShape, DEFAULT_EXPRESSION_LIMITS } from './shape'
export { EXPRESSION_UNICODE_VERSION } from './text'
export { parseDuration as parseExpressionDuration, parseInstant as parseExpressionInstant } from './time'
export type { DeepReadonly, ExpressionAbsentSource, ExpressionBranchRecord, ExpressionCollect, ExpressionComparisonOperator, ExpressionComparisonRecord, ExpressionComparisonSite, ExpressionConcat, ExpressionDefinition, ExpressionDefinitionRef, ExpressionDependencies, ExpressionDependencyEntry, ExpressionDiagnostic, ExpressionDiagnosticCode, ExpressionEvaluationRequest, ExpressionEvaluationResult, ExpressionFieldType, ExpressionFoldLetters, ExpressionFollowUpClaim, ExpressionFollowUpEvaluation, ExpressionFormula, ExpressionInnerListType, ExpressionInputRecord, ExpressionInputs, ExpressionInputScalar, ExpressionInputValue, ExpressionItemResult, ExpressionLimits, ExpressionListEdit, ExpressionListMap, ExpressionListSource, ExpressionListType, ExpressionLiteral, ExpressionNode, ExpressionNoun, ExpressionNumericRefinement, ExpressionOnlyIf, ExpressionOpenSetType, ExpressionOptional, ExpressionOrderKey, ExpressionOutputValue, ExpressionPatternCharacters, ExpressionPatternPart, ExpressionPredicate, ExpressionPredicateDefinition, ExpressionProperty, ExpressionPropertyEvaluation, ExpressionPropertyEvaluationRequest, ExpressionReadRecord, ExpressionReadTarget, ExpressionRecordType, ExpressionRefType, ExpressionRoundingMode, ExpressionRun, ExpressionScalarType, ExpressionSetElementType, ExpressionUnit, ExpressionValueType, SourcePath } from './types'

/**
 * wire format 的版本（D366）：`defineExpression` 接受的定義格式。格式改變時版本加一；呼叫端的編譯器以這個版本為目標，
 * 物件本身不帶版本。
 */
export const EXPRESSION_FORMAT_VERSION = 18
export type { ExpressionUncertainEvaluation, ExpressionUncertainFollowUp, ExpressionUncertainInputs, ExpressionUncertainItem, ExpressionUncertainNext, ExpressionUncertainPropertyEvaluation, ExpressionUncertainRecord, ExpressionUnknown } from './unknown'
export { UNKNOWN_VALUE } from './unknown'
