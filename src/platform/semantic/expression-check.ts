import { checkExpression, proveExpression, type ExpressionCheckResult, type ExpressionClaim, type ExpressionProofLimits, type ExpressionProofResult, type ValidatedExpressionDefinition } from 'bedrock/expression'

import { activeProofLimits } from './check-limits'

/**
 * 證明和抽樣的呼叫（W-03g2、結論衝突的比對共用）：照目前的上限（或給的上限）問 `bedrock/expression`。它丟出例外（內部錯誤，例如性質改寫不出來）時，這一個主張是檢查沒有完成，
 * 不讓一條 Rule 弄壞整個 Workspace 的 validate 和覆蓋；`internal` 是例外的訊息，給診斷寫原因。
 */
export type ProofFailure = Readonly<{ status: 'incomplete'; reason: 'invalid'; proof?: undefined; counts?: undefined; internal: string }>

export function checkClaimResult(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, limits: Partial<ExpressionProofLimits> = activeProofLimits()): ExpressionCheckResult | ProofFailure {
	try {
		return checkExpression(handle, claim, { limits })
	}
	catch (error) {
		return failure(error)
	}
}

export function proveClaim(handle: ValidatedExpressionDefinition, claim: ExpressionClaim): ExpressionProofResult | ProofFailure {
	try {
		return proveExpression(handle, claim, { limits: activeProofLimits() })
	}
	catch (error) {
		return failure(error)
	}
}

const failure = (error: unknown): ProofFailure => ({ status: 'incomplete', reason: 'invalid', internal: (error instanceof Error ? error.message : String(error)).slice(0, 200) })
