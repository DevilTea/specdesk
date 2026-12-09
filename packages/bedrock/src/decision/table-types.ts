// 決策表的序列化型別（D326 第 1、3 點，D344 第 4 點）。決策表和 First Match 的決策圖是兩種獨立的格式，共用 core 的純量
// 型別、十進位和格點，決策圖的格式和行為不變（D305、D310）。
import type { BooleanScalarType, DecimalScalarType, EnumScalarType, IntegerScalarType, MoneyScalarType, ScalarRange } from '../core/scalar'
import type { DecisionDiagnostic, DecisionLiteral } from './types'

/**
 * 欄的型別：core 的純量型別。integer、decimal、money 可以加上範圍 `min`、`max`（十進位字串，要在型別的格點上），沒寫的
 * 一邊延伸到無限大。單位不進 decision。
 */
export type DecisionTableType
	= | BooleanScalarType
		| (IntegerScalarType & ScalarRange)
		| (DecimalScalarType & ScalarRange)
		| (MoneyScalarType & ScalarRange)
		| EnumScalarType

/** 單一的值：boolean 欄寫 `true`、`false`，enum 欄寫 `values` 裡的字串，數值欄寫十進位字串（money 不另外寫幣別）。 */
export type DecisionTableValue = boolean | string

/** 數值的區間：下界寫 `gt` 或 `gte`、上界寫 `lt` 或 `lte`，至少寫一邊；沒寫的一邊延伸到無限大。 */
export interface DecisionTableInterval {
	gt?: string
	gte?: string
	lt?: string
	lte?: string
}

/** 一個欄的條件：單一的值或區間；陣列表示聯集。 */
export type DecisionTableCondition = DecisionTableValue | DecisionTableInterval
export type DecisionTableCell = DecisionTableCondition | readonly DecisionTableCondition[]

/** 欄名 → 條件。沒寫的欄是任何值；沒寫 `when` 時規則對每個輸入都成立。 */
export type DecisionTableWhen = Readonly<Record<string, DecisionTableCell>>

export interface DecisionTableRule {
	/** 規則的 ID；同一張表裡的規則和不可能的組合不能有重複的 ID。 */
	id: string
	when?: DecisionTableWhen
	/** 每一個輸出都要寫，值要在輸出的型別裡。 */
	then: Readonly<Record<string, DecisionTableValue>>
}

/** 不可能的組合：不帶理由（D344 第 4 點）。 */
export interface DecisionTableInfeasible {
	id: string
	when: DecisionTableWhen
}

/**
 * hit policy（D235、D326 第 3 點）：
 * - `unique`：命中多條規則時，輸出都相同才有結果，否則是矛盾。
 * - `first`：依規則的順序，第一條命中的規則決定結果。
 * - `deny-overrides`：命中的規則裡有 deny 規則時只看 deny 規則，沒有時看全部命中的規則；那一組的輸出都相同才有結果。
 */
export type DecisionTableHitPolicy = 'unique' | 'first' | 'deny-overrides'

/** deny-overrides 的 deny：`output` 這個輸出的值在 `values` 裡的規則是 deny 規則。 */
export interface DecisionTableDeny {
	output: string
	values: readonly DecisionTableValue[]
}

export interface DecisionTable {
	/** 輸入欄：名稱 → 型別，至少一個。 */
	inputs: Readonly<Record<string, DecisionTableType>>
	/** 輸出：名稱 → 型別，至少一個。 */
	outputs: Readonly<Record<string, DecisionTableType>>
	hitPolicy: DecisionTableHitPolicy
	/** deny-overrides 一定要寫，其他 hit policy 不能寫。 */
	deny?: DecisionTableDeny
	/** 規則，順序有意義。 */
	rules: readonly DecisionTableRule[]
	infeasible?: readonly DecisionTableInfeasible[]
}

/**
 * match 的狀態：
 * - `decided`：決定的那組規則（`deciding`）輸出都相同，`outputs` 是那個輸出。
 * - `gap`：沒有規則命中。
 * - `contradiction`：決定的那組規則輸出不同。
 */
export type DecisionTableMatchStatus = 'decided' | 'gap' | 'contradiction'

interface MatchCommon {
	success: true
	/** 條件成立的規則 ID，照規則的順序。 */
	matched: readonly string[]
	/** 依 hit policy 決定結果的那組規則 ID，照規則的順序。 */
	deciding: readonly string[]
	/** 輸入落在哪些不可能的組合（ID，照宣告的順序）。不影響 `status`，由呼叫端解讀。 */
	infeasible: readonly string[]
}

export type DecisionTableMatchResult
	= | (MatchCommon & { status: 'decided', outputs: Readonly<Record<string, DecisionLiteral>> })
		| (MatchCommon & { status: 'gap' | 'contradiction' })
		| { success: false, diagnostics: readonly DecisionDiagnostic[] }
