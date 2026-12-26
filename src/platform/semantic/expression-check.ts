import { checkExpression, proveExpression, type ExpressionCheckResult, type ExpressionClaim, type ExpressionProofLimits, type ExpressionProofResult, type ValidatedExpressionDefinition } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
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

/**
 * 一份定義（編譯後的，或存放的型別和運算式）裡會不會有沒有值的東西（D498 (1)）：有 `optional`、`onlyIf`（D509）的型別，寫了 `{ absent: true }`，取第一筆（一筆符合的都沒有時沒有值），或清單公式的每一筆是整筆照抄（欄位可以不給時讀得到）。都沒有時不必問「會不會讀到沒有的值」：答案一定是不會，既有的規格
 * 也不多花預算。
 */
export function mayLackValue(definition: unknown): boolean {
	const found = (value: unknown): boolean => Array.isArray(value) ? value.some(found) : isRecord(value) && (value.optional === true || value.onlyIf !== undefined || value.absent === true || (value.op === 'collect' && (value.first === true || value.of === undefined)) || Object.values(value).some(found))
	return found(definition)
}

/**
 * 一份定義裡的 `collect` 會不會並列（D498 (2)）：取第一筆、有 `limit`，或型別宣告 `ordered` 的清單公式。都沒有時不必問：留下的是符合的每一筆，先後不算內容。公式要連 `type`（解析過的）一起給。
 */
export function mayTie(definition: unknown, ordered = false): boolean {
	if (Array.isArray(definition)) return definition.some(item => mayTie(item, ordered))
	if (!isRecord(definition)) return false
	const { op, first, limit, type } = definition
	const inside = ordered || (isRecord(type) && type.type === 'list' && type.ordered === true)
	return (op === 'collect' && (first === true || limit !== undefined || ordered)) || Object.values(definition).some(item => mayTie(item, inside))
}

/**
 * 直接寫的運算會不會求不出值（D540）：只有除數不是固定數字的除法。引用的公式和 Predicate 不看，它們自己會報（`formula.evaluation_failure`）；讀到沒有的值和並列另外問（{@link mayLackValue}、{@link mayTie}）。
 */
export function mayDivideByZero(written: unknown): boolean {
	if (Array.isArray(written)) return written.some(mayDivideByZero)
	if (!isRecord(written)) return false
	const divisor = written.op === 'div' && Array.isArray(written.args) ? written.args[1] : undefined
	const literal = isRecord(divisor) && isRecord(divisor.literal) ? Number(divisor.literal.value) : undefined
	return (divisor !== undefined && !literal) || Object.values(written).some(mayDivideByZero)
}

const failure = (error: unknown): ProofFailure => ({ status: 'incomplete', reason: 'invalid', internal: (error instanceof Error ? error.message : String(error)).slice(0, 200) })
