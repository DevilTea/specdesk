// 三值（是、否、不知道）求值的輸入和結果（docs/rfc/domains/17-state-model.md §1.5）。「不知道」是呼叫端還不知道這個值是什麼，和「求不出值」（除以零、沒有給、並列）是兩件事，結果分開寫。
import type { ExpressionDiagnostic, ExpressionInputRecord, ExpressionInputs, ExpressionInputScalar, ExpressionInputValue, ExpressionItemResult, ExpressionOutputValue } from './types'

/**
 * 不知道是什麼的值，寫在輸入裡值的位置：整個名詞、`record` 的一部分、list 的一筆的一個欄位（包括裡面的清單和集合）。照物件本身比，所以複製過的（`JSON.parse`、`structuredClone`）不算，會被當成不合型別。
 */
export const UNKNOWN_VALUE = Object.freeze({ unknown: true } as const)
export type ExpressionUnknown = typeof UNKNOWN_VALUE

export interface ExpressionUncertainRecord { readonly [field: string]: ExpressionInputScalar | ExpressionUnknown | ExpressionInputRecord | ExpressionUncertainRecord | readonly (ExpressionInputRecord | ExpressionUncertainRecord)[] }
/** {@link ExpressionInputs}，有的地方是 {@link UNKNOWN_VALUE}。 */
export type ExpressionUncertainInputs = Readonly<Record<string, ExpressionInputValue | ExpressionUnknown | ExpressionUncertainRecord | readonly ExpressionUncertainRecord[]>>

export type ExpressionUncertainItem<T> = ExpressionItemResult<T> | { readonly status: 'unknown' }
export type ExpressionUncertainEvaluation
	= | { success: true, formulas: Readonly<Record<string, ExpressionUncertainItem<ExpressionOutputValue>>>, predicates: Readonly<Record<string, ExpressionUncertainItem<boolean>>> }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * 一個性質。`unknown` 是結論不知道；第二組輸入算得出來時照樣寫在 `followUp`，不知道的地方是 {@link UNKNOWN_VALUE}。
 */
export type ExpressionUncertainPropertyEvaluation
	= | { success: true, outcome: 'holds' | 'violated' | 'unknown', followUp?: ExpressionUncertainInputs }
		| { success: true, outcome: 'unmet' }
		| { success: true, outcome: 'discarded' | 'failed', diagnostic: ExpressionDiagnostic, followUp?: ExpressionUncertainInputs }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * `followUp` 的一個名詞做完之後的值。`value` 不知道的地方是 {@link UNKNOWN_VALUE}，包括求不出的（`diagnostic` 是其中一個原因）；不知道的地方合不合型別，由呼叫端判斷。`outside` 是確定不合這個名詞的型別：
 * 超出範圍、一定要有值的地方沒有值、筆數太多，或新的那一份清單裡識別值重複（`map` 改的識別值不看）。
 */
export type ExpressionUncertainNext
	= | { readonly status: 'value', readonly value: ExpressionUncertainInputs[string], readonly diagnostic?: ExpressionDiagnostic }
		| { readonly status: 'outside', readonly diagnostic: ExpressionDiagnostic }
export type ExpressionUncertainFollowUp
	= | { success: true, nouns: Readonly<Record<string, ExpressionUncertainNext>> }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/** 拿掉不知道的地方；`removed` 是拿掉了哪些位置（JSON）。 */
export function withoutUnknowns(value: unknown, removed: Set<string>, path: readonly (string | number)[] = []): unknown {
	if (typeof value !== 'object' || value === null)
		return value
	if (Array.isArray(value))
		return value.map((item, index) => withoutUnknowns(item, removed, [...path, index]))
	return Object.fromEntries(Object.entries(value)
		.flatMap(([key, item]) => {
			if (item === UNKNOWN_VALUE) {
				removed.add(JSON.stringify([...path, key]))
				return []
			}
			return [[key, withoutUnknowns(item, removed, [...path, key])]]
		}))
}
