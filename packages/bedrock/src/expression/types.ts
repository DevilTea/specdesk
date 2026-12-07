// bedrock/expression 的序列化型別（D306、D307、D310；實驗性 API）。
// 名詞（有型別的定義）、公式（Formula）和判斷（Predicate）共用同一套 Expression：Predicate 是回傳 Boolean 的 Expression。
import type { DiagnosticBase } from '../core/diagnostic'
import type { SourcePath } from '../core/types'

export type { DeepReadonly, SourcePath } from '../core/types'

/** 乘除和 round 的捨入方式。 */
export type ExpressionRoundingMode = 'half-up' | 'half-even' | 'down' | 'up' | 'floor' | 'ceiling'

/**
 * 純量的型別。數值的範圍和值都用十進位字串，求值時是精確十進位，不經過 JS number。
 * - `integer`：整數。
 * - `decimal`：最多 `scale` 位小數的十進位數。
 * - `money`：帶幣別的金額，最多 `scale` 位小數；不同幣別不能相加、比較。
 */
export type ExpressionScalarType
	= | { type: 'boolean' }
		| { type: 'integer', min?: string, max?: string }
		| { type: 'decimal', scale: number, min?: string, max?: string }
		| { type: 'money', currency: string, scale: number, min?: string, max?: string }
		| { type: 'enum', values: readonly string[] }

/** 名詞的型別：純量，或明細這種 record 的 list。 */
export type ExpressionValueType
	= | ExpressionScalarType
		| { type: 'list', item: Readonly<Record<string, ExpressionScalarType>>, maxItems?: number }

export interface ExpressionNoun {
	type: ExpressionValueType
	description?: string
}

export type ExpressionLiteral
	= | { type: 'boolean', value: boolean }
		| { type: 'integer', value: string }
		| { type: 'decimal', value: string }
		| { type: 'money', currency: string, value: string }
		| { type: 'enum', value: string }

export type ExpressionNode
	= | { literal: ExpressionLiteral }
		| { noun: string }
		| { formula: string }
		/** 只能出現在 `sum` 的 `of` 和 `where` 裡：目前這一筆明細的欄位。 */
		| { field: string }
		| { op: 'add' | 'sub', args: readonly [ExpressionNode, ExpressionNode] }
		| { op: 'mul' | 'div', args: readonly [ExpressionNode, ExpressionNode], scale?: number, rounding?: ExpressionRoundingMode }
		| { op: 'round', arg: ExpressionNode, scale: number, rounding: ExpressionRoundingMode }
		| { op: 'min' | 'max', args: readonly ExpressionNode[] }
		| { op: 'if', condition: ExpressionPredicate, then: ExpressionNode, else: ExpressionNode }
		| { op: 'sum', list: string, of: ExpressionNode, where?: ExpressionPredicate }

export type ExpressionComparisonOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'

/** 和 decision 的 Predicate 同一種形狀，運算元是 expression 的 Expression；另外可以用名稱引用別的 Predicate。 */
export type ExpressionPredicate
	= | { op: ExpressionComparisonOperator, args: readonly [ExpressionNode, ExpressionNode] }
		| { op: 'in', args: readonly [ExpressionNode, readonly ExpressionNode[]] }
		| { op: 'all' | 'any', args: readonly ExpressionPredicate[] }
		| { op: 'not', args: readonly [ExpressionPredicate] }
		| { predicate: string }

export interface ExpressionFormula {
	type: ExpressionScalarType
	expression: ExpressionNode
	description?: string
}

export interface ExpressionPredicateDefinition {
	predicate: ExpressionPredicate
	description?: string
}

export interface ExpressionDefinition {
	nouns: Readonly<Record<string, ExpressionNoun>>
	formulas?: Readonly<Record<string, ExpressionFormula>>
	predicates?: Readonly<Record<string, ExpressionPredicateDefinition>>
}

/** expression 產生的 diagnostic code（D311：UPPER_SNAKE，不加 namespace）。 */
export type ExpressionDiagnosticCode
	= | 'JSON_INVALID'
		| 'SHAPE_INVALID'
		| 'NAME_INVALID'
		| 'NUMBER_INVALID'
		| 'RANGE_INVALID'
		| 'UNKNOWN_NOUN'
		| 'UNKNOWN_FORMULA'
		| 'UNKNOWN_PREDICATE'
		| 'UNKNOWN_FIELD'
		| 'FIELD_OUTSIDE_LIST'
		| 'NESTED_SUM'
		| 'REFERENCE_CYCLE'
		| 'TYPE_MISMATCH'
		| 'CURRENCY_MISMATCH'
		| 'SCALE_MISMATCH'
		| 'ROUNDING_REQUIRED'
		| 'DEFINITION_LIMIT'
		| 'DEFINITION_NOT_VALIDATED'
		| 'INPUT_MISSING'
		| 'INPUT_INVALID'
		| 'INPUT_OUT_OF_RANGE'
		| 'INPUT_UNEXPECTED'
		| 'RESULT_OUT_OF_RANGE'
		| 'DIVISION_BY_ZERO'
		| 'EVALUATION_LIMIT'
		| 'QUERY_INVALID'
		| 'PROOF_UNSUPPORTED'

/**
 * `error`：寫入或求值的錯誤；`incomplete`：上限用完或不支援的證明，不代表違規。和 lifecycle 一樣用 severity 表示未完成
 * （decision 用 code 和外層的 status；D311 不合併 severity）。
 */
export interface ExpressionDiagnostic extends DiagnosticBase<ExpressionDiagnosticCode, 'error' | 'incomplete', SourcePath> {
	related?: readonly SourcePath[]
}

/** 輸入：數值用十進位字串（money 的幣別由名詞的型別決定），boolean 用 boolean，enum 用字串，list 用物件陣列。 */
export type ExpressionInputValue = string | boolean | readonly Readonly<Record<string, string | boolean>>[]
export type ExpressionInputs = Readonly<Record<string, ExpressionInputValue>>

/** 公式的結果：數值寫成宣告的 scale 的十進位字串（例如 money scale 2 是 `"1080.00"`）。 */
export type ExpressionOutputValue
	= | { type: 'boolean', value: boolean }
		| { type: 'integer', value: string }
		| { type: 'decimal', value: string }
		| { type: 'money', currency: string, value: string }
		| { type: 'enum', value: string }

export type ExpressionItemResult<T>
	= | { status: 'value', value: T }
		| { status: 'failed', diagnostic: ExpressionDiagnostic }

export type ExpressionEvaluationResult
	= | { success: true, formulas: Readonly<Record<string, ExpressionItemResult<ExpressionOutputValue>>>, predicates: Readonly<Record<string, ExpressionItemResult<boolean>>> }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

export interface ExpressionEvaluationRequest {
	formulas?: readonly string[]
	predicates?: readonly string[]
}

/** 每個公式或 Predicate 依賴的名詞和公式（直接的和遞移的），以及反過來誰依賴它（給 Impact 用）。 */
export interface ExpressionDependencyEntry {
	nouns: readonly string[]
	formulas: readonly string[]
	predicates: readonly string[]
	transitiveNouns: readonly string[]
	transitiveFormulas: readonly string[]
	transitivePredicates: readonly string[]
}
export interface ExpressionDependencies {
	formulas: Readonly<Record<string, ExpressionDependencyEntry>>
	predicates: Readonly<Record<string, ExpressionDependencyEntry>>
	/** key 是名詞、公式或 Predicate 的名稱，值是遞移依賴它的公式和 Predicate（`formula:<名稱>`、`predicate:<名稱>`）。 */
	dependents: Readonly<Record<string, readonly string[]>>
}

export interface ExpressionLimits {
	/** 一份 definition 裡的運算式節點總數。 */
	maxNodes: number
	/** 運算式的巢狀深度。 */
	maxDepth: number
	/** 一次求值的 work 單位（每個節點算一次）。 */
	maxWork: number
	/** 一個 list 輸入最多幾筆。 */
	maxListItems: number
	/**
	 * 一個數值最多幾位數字（不算正負號和小數點）。輸入、字面值和每一步運算的結果都檢查；運算依結果的位數扣 work，
	 * 所以連續相乘造成的大數會在這裡停下來，回報 EVALUATION_LIMIT（定義裡的字面值是 DEFINITION_LIMIT）。
	 */
	maxDigits: number
}
