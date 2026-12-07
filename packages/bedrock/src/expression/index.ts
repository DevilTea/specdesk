// bedrock/expression：有型別的名詞、Formula 和 Predicate（D306、D307、D310）。實驗性 API，形狀會依訂單付款 spike 的
// 結果調整；specdesk app 還沒有使用。
export type { DefineExpressionResult, ValidatedExpressionDefinition } from './definition'
export { DEFAULT_EXPRESSION_LIMITS, defineExpression, getExpressionDependencies } from './definition'
export { evaluateExpression, proveExpression } from './evaluation'
export type { DeepReadonly, ExpressionComparisonOperator, ExpressionDefinition, ExpressionDependencies, ExpressionDependencyEntry, ExpressionDiagnostic, ExpressionDiagnosticCode, ExpressionEvaluationRequest, ExpressionEvaluationResult, ExpressionFormula, ExpressionInputs, ExpressionInputValue, ExpressionItemResult, ExpressionLimits, ExpressionLiteral, ExpressionNode, ExpressionNoun, ExpressionOutputValue, ExpressionPredicate, ExpressionPredicateDefinition, ExpressionRoundingMode, ExpressionScalarType, ExpressionValueType, SourcePath } from './types'
