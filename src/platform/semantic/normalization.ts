import { anchorsOf } from './anchors'
import { RULE_EXPRESSION_FIELD } from './schema'

/**
 * 正規化覆蓋率（W-07；11 §6「正規化覆蓋率」〔共識：D398、D402〕）：一條 Rule 有沒有機器讀得懂的內文，和測試依據覆蓋（D264）是兩件事。
 *
 * - **算結構化內文的**：決策表、公式、Predicate、Lifecycle 的錨點；例子表掛在 Scenario 上，已經算在測試依據覆蓋，不算（D402 第 1 點）。
 *   只看 Rule 自己的內容：invariant 錨點連到的 Predicate（`anchors[].predicate`，可以是別的 Rule 的，D384）不算這條 Rule 的 Predicate，
 *   這條 Rule 照「只有錨點」算、有數字時照樣提示。這是實作的判讀，D402 沒有說到。
 * - **分母**：沒有軟刪除的 Rule，扣掉標了「不需要正規化」（`normalizationNotNeeded`，只存 `true`）的（D402 第 2 點）。
 * - **提示**：statement 的文字裡有阿拉伯數字（全形也算）或百分比符號，卻沒有決策表、公式或 Predicate（只有錨點的也算）的 Rule，
 *   有一筆資訊 {@link NORMALIZATION_HINT_CODE}（D402 第 3、4 點）。只看文字片段；引用片段是名詞或 Rule 的 ID，不看（Rule 的 statement 沒有值的片段，那只在 Scenario 的步驟裡）。
 *   第一版不認中文數字，也不排除章節、D 編號這類引用的寫法（D402 第 3 點「第一版只認阿拉伯數字」）。
 */

/** 「不需要正規化」的欄位（D402 第 2 點，欄位名稱是實作細節）。 */
export const NORMALIZATION_NOT_NEEDED_FIELD = 'normalizationNotNeeded'

/** statement 有數字、卻沒有決策表、公式或 Predicate 的提示（資訊，不屬於 11 §7.4 的四種，D402 第 4 點）。 */
export const NORMALIZATION_HINT_CODE = 'rule.normalization_hint'

/** 算進正規化覆蓋率的結構化內文。 */
export type NormalizationContent = 'decisionTable' | 'formula' | 'predicate' | 'anchor'

/** 一條 Rule 的正規化狀態。 */
export type RuleNormalization = Readonly<{
	/** 這條 Rule 有的結構化內文，照 {@link NormalizationContent} 的順序；空的就不在分子裡。 */
	structured: readonly NormalizationContent[]
	/** 標了「不需要正規化」：不進分母、也不提示。 */
	notNeeded?: true
	/** statement 的文字裡有數字，卻沒有決策表、公式或 Predicate（{@link NORMALIZATION_HINT_CODE}）。 */
	hint?: true
}>

/** 一組 Rule 的正規化覆蓋率：`structured / counted`。`counted` 是 0 時沒有比例。 */
export type NormalizationSummary = Readonly<{
	/** 分母：沒有標「不需要正規化」的 Rule。 */
	counted: number
	/** 分子：分母裡有結構化內文的 Rule。 */
	structured: number
	/** 標了「不需要正規化」、不進分母的 Rule。 */
	notNeeded: number
	/** 有提示的 Rule。 */
	hints: number
}>

// 阿拉伯數字（半形、全形）和百分比符號（半形、全形）。
const NUMBER_SIGN = /[0-9０-９%％]/u

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** statement 的文字片段裡有沒有阿拉伯數字（全形也算）或百分比符號。 */
export function statementHasNumber(statement: unknown): boolean {
	if (typeof statement === 'string') return NUMBER_SIGN.test(statement)
	if (!Array.isArray(statement)) return false
	return statement.some(fragment => isRecord(fragment) && typeof fragment.text === 'string' && NUMBER_SIGN.test(fragment.text))
}

const hasEntries = (value: unknown): boolean => isRecord(value) && Object.keys(value).length > 0

/** 一條 Rule（存放的內容）的正規化狀態。 */
export function ruleNormalization(data: Readonly<Record<string, unknown>>): RuleNormalization {
	const expression = data[RULE_EXPRESSION_FIELD]
	const structured: NormalizationContent[] = []
	if (Object.hasOwn(data, 'decisionTable')) structured.push('decisionTable')
	if (isRecord(expression) && hasEntries(expression.formulas)) structured.push('formula')
	if (isRecord(expression) && hasEntries(expression.predicates)) structured.push('predicate')
	if (anchorsOf(data).length > 0) structured.push('anchor')
	if (data[NORMALIZATION_NOT_NEEDED_FIELD] === true) return { structured, notNeeded: true }
	const checkable = structured.some(content => content !== 'anchor')
	return !checkable && statementHasNumber(data.statement) ? { structured, hint: true } : { structured }
}

/** 一組 Rule 的正規化覆蓋率。 */
export function summarizeNormalization(rules: Iterable<RuleNormalization>): NormalizationSummary {
	let counted = 0
	let structured = 0
	let notNeeded = 0
	let hints = 0
	for (const rule of rules) {
		if (rule.notNeeded) {
			notNeeded += 1
			continue
		}
		counted += 1
		if (rule.structured.length > 0) structured += 1
		if (rule.hint) hints += 1
	}
	return { counted, structured, notNeeded, hints }
}

/** 提示的訊息（英文，和其他診斷一樣）。 */
export function normalizationHintMessage(nodeId: string): string {
	return `The statement of the Rule ${nodeId} has a number, but the Rule has no decision table, formula or Predicate, so nothing checks that number. Write it as structured content, or mark the Rule normalizationNotNeeded if it cannot be written that way (11 §6, D402). This is information only and blocks nothing.`
}
