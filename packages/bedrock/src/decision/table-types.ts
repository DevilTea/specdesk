// 決策表的序列化型別（D326 第 1、3 點，D344 第 4 點）。決策表和 First Match 的決策圖是兩種獨立的格式，共用 core 的純量
// 型別、十進位和格點，決策圖的格式和行為不變（D305、D310）。
import type { BooleanScalarType, DecimalScalarType, EnumScalarType, IntegerScalarType, MoneyScalarType, ScalarRange } from '../core/scalar'
import type { DecisionDiagnostic, DecisionLiteral, SourcePath } from './types'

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

/**
 * 輸入欄的型別：`optional` 是這一欄可以沒有值（D498 (1)），沒有值是另外一種值，和 `false`、`"0"` 都不同。輸出一定有值，不能寫。
 */
export type DecisionTableInputType = DecisionTableType & { optional?: true }

/** 單一的值：boolean 欄寫 `true`、`false`，enum 欄寫 `values` 裡的字串，數值欄寫十進位字串（money 不另外寫幣別）。 */
export type DecisionTableValue = boolean | string

/** 數值的區間：下界寫 `gt` 或 `gte`、上界寫 `lt` 或 `lte`，至少寫一邊；沒寫的一邊延伸到無限大。 */
export interface DecisionTableInterval {
	gt?: string
	gte?: string
	lt?: string
	lte?: string
}

/** `optional` 的欄有沒有值：`true` 是沒有值，`false` 是有值、不管是多少。 */
export interface DecisionTableAbsence {
	absent: boolean
}

/** 一個欄的條件：單一的值、區間，或有沒有值；陣列表示聯集。單一的值和區間都只在有值時成立。 */
export type DecisionTableCondition = DecisionTableValue | DecisionTableInterval | DecisionTableAbsence
export type DecisionTableCell = DecisionTableCondition | readonly DecisionTableCondition[]

/** 欄名 → 條件。沒寫的欄是任何值，包括沒有值；沒寫 `when` 時規則對每個輸入都成立。 */
export type DecisionTableWhen = Readonly<Record<string, DecisionTableCell>>

export interface DecisionTableRule {
	/** 規則的 ID；同一張表裡的規則和不可能的組合不能有重複的 ID。 */
	id: string
	when?: DecisionTableWhen
	/** 每一個輸出都要寫，值要在輸出的型別裡。 */
	then: Readonly<Record<string, DecisionTableValue>>
}

/** 不可能的組合：不帶理由（D344 第 4 點）。落在這裡的輸入在值域之外，match 回傳 `INPUT_DOMAIN`（D371）。 */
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
	inputs: Readonly<Record<string, DecisionTableInputType>>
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
}

export type DecisionTableMatchResult
	= | (MatchCommon & { status: 'decided', outputs: Readonly<Record<string, DecisionLiteral>> })
		| (MatchCommon & { status: 'gap' | 'contradiction' })
		| { success: false, diagnostics: readonly DecisionDiagnostic[] }

/**
 * 區域：互不相交的方塊。每個方塊寫成和 `when` 相同的條件，沒寫的欄是整欄（包括欄的範圍）；數值寫成格點上的閉區間，
 * 只有一個值時寫成那個值，多段時寫成陣列。空的陣列是空的區域。
 */
export type DecisionTableRegion = readonly DecisionTableWhen[]

/** 一欄的輸入：字面值，`optional` 的欄沒有值時是 `{ absent: true }`。 */
export type DecisionTableInput = DecisionLiteral | { absent: true }

/** 一組輸入，寫法和 `matchDecisionTable` 的輸入相同。 */
export type DecisionTableInputs = Readonly<Record<string, DecisionTableInput>>

/** 分析和比較的選項。`exclude` 是額外排除的區域，寫法和 `when` 相同，和不可能的組合一樣從可能的值域拿掉。 */
export interface DecisionTableAnalysisOptions {
	exclude?: readonly DecisionTableWhen[]
}

/** 有沒有某種輸入：有的時候附一組見證；`unknown` 是檢查的預算用完。 */
export type DecisionTableExistence
	= | { exists: true, witness: DecisionTableInputs }
		| { exists: false }
		| { exists: 'unknown' }

/** 一組決定結果的規則（照規則的順序）和它們決定結果的區域。 */
export interface DecisionTableRuleGroup {
	rules: readonly string[]
	region: DecisionTableRegion
}

/** 一條規則的區域：`matches` 是條件成立的可能輸入，`decides` 是它在決定結果的那組規則裡的可能輸入。 */
export interface DecisionTableRuleRegions {
	id: string
	matches: DecisionTableRegion
	decides: DecisionTableRegion
}

/**
 * 一個輸出的一組值和它的區域：決定結果的那組規則在這個輸出上給出的值剛好是 `values` 的可能輸入。決定的輸入只有一個值；
 * 矛盾的輸入可能有多個值（在這個輸出上一致時仍然是一個）。`values` 照規則裡第一次出現的順序。
 */
export interface DecisionTableOutputRegion {
	values: readonly DecisionLiteral[]
	region: DecisionTableRegion
}

interface AnalysisCommon {
	success: true
	/** 方塊代數的工作集最多同時有幾個方塊。 */
	boxes: number
	/** 有沒有缺口。 */
	gap: DecisionTableExistence
	/** 有沒有矛盾（依 hit policy 的意思）。 */
	contradiction: DecisionTableExistence
}

/**
 * 決策表的分析結果：
 * - `complete`：方塊代數算完，每一項都完整列出。
 * - `fallback`：方塊代數超過預算，缺口和矛盾改由 solver 判斷；已經算完的區域照列（`possible`、`rules[].matches`、
 *   `unreachable`），沒有算完的不列。
 * - `incomplete`：solver 也超過預算，`gap` 或 `contradiction` 是 `unknown`；已經算完的區域照列。
 */
export type DecisionTableAnalysis
	= | (AnalysisCommon & {
		status: 'complete'
		/** 可能的值域：欄的值域減掉不可能的組合和排除的區域。 */
		possible: DecisionTableRegion
		rules: readonly DecisionTableRuleRegions[]
		/** 沒有任何可能的輸入命中的規則。 */
		unreachable: readonly string[]
		gaps: DecisionTableRegion
		/** unique 下命中多條、輸出都相同的區域，依那組規則分組。 */
		overlaps: readonly DecisionTableRuleGroup[]
		/** 決定結果的那組規則輸出不同的區域，依那組規則分組。 */
		contradictions: readonly DecisionTableRuleGroup[]
		/** 有命中的可能輸入，但從來不在決定結果的那組規則裡的規則。 */
		ineffective: readonly string[]
		/** 輸出名稱 → 有區域的值的集合，依值在規則裡第一次出現的順序排列。缺口不在裡面。 */
		outputs: Readonly<Record<string, readonly DecisionTableOutputRegion[]>>
	})
	| (AnalysisCommon & {
		status: 'fallback' | 'incomplete'
		possible?: DecisionTableRegion
		rules?: readonly Omit<DecisionTableRuleRegions, 'decides'>[]
		unreachable?: readonly string[]
	})
	| { success: false, diagnostics: readonly DecisionDiagnostic[] }

/** 一組輸入在一張表上的結果：值域之外（不可能的組合或排除的區域）、缺口、矛盾，或決定的輸出。 */
export type DecisionTableOutcome
	= | { status: 'outside' | 'gap' | 'contradiction' }
		| { status: 'decided', outputs: Readonly<Record<string, DecisionLiteral>> }

/**
 * 行為差異的種類：
 * - `output-changed`：兩邊都決定，輸出不同。
 * - `coverage-gained`：原本是缺口或值域之外，之後有規則回答（決定或矛盾）。
 * - `coverage-lost`：原本有規則回答，之後是缺口或值域之外。
 * - `contradiction-added`、`contradiction-removed`：決定變成矛盾、矛盾變成決定。
 * - `domain-changed`：缺口和值域之外互換。
 */
export type DecisionTableDifferenceKind = 'output-changed' | 'coverage-gained' | 'coverage-lost' | 'contradiction-added' | 'contradiction-removed' | 'domain-changed'

export interface DecisionTableDifference {
	kind: DecisionTableDifferenceKind
	before: DecisionTableOutcome
	after: DecisionTableOutcome
	region: DecisionTableRegion
}

/** 行為比較的結果。`incomplete` 是方塊代數超過預算，`differences` 只列出已經算出來的部分。 */
export type DecisionTableComparison
	= | { success: true, status: 'complete' | 'incomplete', boxes: number, differences: readonly DecisionTableDifference[] }
		| { success: false, diagnostics: readonly DecisionDiagnostic[] }

/** 數值儲存格裡被改的那一處：區間的一邊，或單一的值（`value`）。 */
export interface DecisionTableBound {
	bound: 'gt' | 'gte' | 'lt' | 'lte' | 'value'
	value: string
}

/**
 * 決策表的 mutant：只改一處規則的數值儲存格，端點往下或往上一個格點（`decrease`、`increase`），或開閉互換（`toggle`）。
 * 單一的值 v 當成 v～v：`decrease` 是 v−格點～v（`after.bound` 是 `gte`），`increase` 是 v～v+格點（`after.bound` 是 `lte`）。
 */
export interface DecisionTableMutant {
	rule: string
	/** 被改的位置，例如 `["rules", 1, "when", "total", "gt"]`；聯集裡的條件多一層索引，單一的值沒有最後的 bound。 */
	path: SourcePath
	change: 'decrease' | 'increase' | 'toggle'
	before: DecisionTableBound
	after: DecisionTableBound
	/** 改過的表格。 */
	table: DecisionTable
}

/** mutant 的選項：`limit` 是最多產生幾個，預設 200。 */
export interface DecisionTableMutantOptions {
	limit?: number
}

export type DecisionTableMutants
	= | { success: true, mutants: readonly DecisionTableMutant[], truncated: boolean }
		| { success: false, diagnostics: readonly DecisionDiagnostic[] }

/** 測試向量：一組輸入和預期的輸出（可以只寫一部分的輸出）。 */
export interface DecisionTableVector {
	inputs: DecisionTableInputs
	outputs: Readonly<Record<string, DecisionLiteral>>
}

/**
 * 一個 mutant 的結果：
 * - `killed`：有一個在原本的表上一致的向量，在 mutant 上不一致（`vector` 是第一個這樣的向量的索引）。
 * - `equivalent`：每一個可能的輸入結果都不變，不算存活。
 * - `survived`：沒有向量分辨得出來，`witness` 是一組分辨得出來的輸入和兩邊的結果。
 * - `unknown`：沒有向量分辨得出來，方塊代數也超過預算，不知道是不是等價。
 */
export type DecisionTableMutantVerdict
	= | { verdict: 'killed', vector: number }
		| { verdict: 'equivalent' | 'unknown' }
		| { verdict: 'survived', witness: { inputs: DecisionTableInputs, before: DecisionTableOutcome, after: DecisionTableOutcome } }

export type DecisionTableMutantAssessment
	= | { success: true, status: 'complete' | 'incomplete', truncated: boolean, results: readonly (DecisionTableMutantVerdict & { mutant: Omit<DecisionTableMutant, 'table'> })[] }
		| { success: false, diagnostics: readonly DecisionDiagnostic[] }
