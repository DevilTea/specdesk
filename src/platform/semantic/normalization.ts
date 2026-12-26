import { anchorsOf } from './anchors'
import { walkNode, walkPredicate, type DefinitionKind, type ExpressionReference, type RuleDefinition } from './expression-format'
import { RULE_EXPRESSION_FIELD } from './schema'

/**
 * 正規化覆蓋率（W-07、W-08；11 §6「正規化覆蓋率」〔共識：D398、D402、D413〕）：一條 Rule 有沒有機器讀得懂的內文，和測試依據覆蓋（D264）是兩件事。
 *
 * - **算結構化內文的**：決策表、公式、Predicate、Lifecycle 的錨點；例子表掛在 Scenario 上，已經算在測試依據覆蓋，不算（D402 第 1 點）。
 *   只看 Rule 自己的內容：invariant 錨點連到的 Predicate（`anchors[].predicate`，可以是別的 Rule 的，D384）不算這條 Rule 的 Predicate，
 *   這條 Rule 照「只有錨點」算。
 * - **分母**：沒有軟刪除的 Rule，扣掉標了「不需要正規化」（`normalizationNotNeeded`，只存 `true`）的（D402 第 2 點）。
 * - **提示**（W-08，D413）：statement 有數值片段（`{ number }`，`fragments.ts`）、卻沒有決策表、公式或 Predicate 的 Rule，有一筆資訊
 *   {@link NORMALIZATION_HINT_CODE}。只有錨點的 Rule 照樣提示，但出現在 invariant 錨點連到的 Predicate 裡的數值不算
 *   （{@link linkedLiterals}、{@link numberAppears}）；每個數值片段都出現時沒有提示。提示列出沒有被檢查到的數值片段。沒有數值片段的 Rule
 *   不提示，文字裡的數字再多也一樣。
 * - **沒有標示的數字**（W-08，D413）：statement 文字片段裡的阿拉伯數字（全形也算）和百分比符號，由 validate 列成資訊
 *   {@link UNMARKED_NUMBER_CODE}（{@link unmarkedNumbers}；診斷在 `index-contributors.ts`）。
 */

/** 「不需要正規化」的欄位（D402 第 2 點，欄位名稱是實作細節）。 */
export const NORMALIZATION_NOT_NEEDED_FIELD = 'normalizationNotNeeded'

/** statement 有數值片段、卻沒有決策表、公式或 Predicate 的提示（資訊，不屬於 11 §7.4 的四種，D402 第 4 點、D413）。 */
export const NORMALIZATION_HINT_CODE = 'rule.normalization_hint'

/** 算進正規化覆蓋率的結構化內文。 */
export type NormalizationContent = 'decisionTable' | 'formula' | 'predicate' | 'anchor'

/** 一條 Rule 的正規化狀態。 */
export type RuleNormalization = Readonly<{
	/** 這條 Rule 有的結構化內文，照 {@link NormalizationContent} 的順序；空的就不在分子裡。 */
	structured: readonly NormalizationContent[]
	/** 標了「不需要正規化」：不進分母、也不提示。 */
	notNeeded?: true
	/** statement 有沒被檢查到的數值片段，卻沒有決策表、公式或 Predicate（{@link NORMALIZATION_HINT_CODE}）。 */
	hint?: true
	/** 有提示時：沒有被檢查到的數值片段的原文，照 statement 裡的順序（重複的照樣列）。 */
	unchecked?: readonly string[]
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

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value)

const hasEntries = (value: unknown): boolean => isRecord(value) && Object.keys(value).length > 0

/** statement 的數值片段的原文，照順序。 */
export function numberFragments(statement: unknown): readonly string[] {
	if (!Array.isArray(statement)) return []
	return statement.flatMap(fragment => isRecord(fragment) && typeof fragment.number === 'string' ? [fragment.number] : [])
}

// ---- 數值片段和連到的 Predicate 比對（11 §6「出現在裡面」〔推得：D359、D369、D413〕） ----

/** 原文裡的一個數字：`value` 是正規形式的十進位字串（沒有正負號），`percent` 是後面緊接著百分比符號，`negative` 是前面緊接著負號。 */
type ExtractedNumber = Readonly<{ value: string; percent: boolean; negative: boolean }>

// 三位一組的千分位（逗號只在這時算數字的一部分），或一串數字，可以有小數；或沒有整數部分的小數（`.5`）。前後不能再接數字，免得把 `1,0000` 的
// 一部分當成千分位。
const NUMBER_IN_TEXT = /(?<!\d)(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?!\d)/gu

/** 十進位字串的正規形式：整數部分沒有多餘的 0，小數部分沒有結尾的 0，沒有小數時沒有小數點。 */
function canonical(integer: string, fraction: string): string {
	const whole = integer.replace(/^0+(?=\d)/u, '')
	const rest = fraction.replace(/0+$/u, '')
	return rest === '' ? whole : `${whole}.${rest}`
}

/** 十進位字串除以 100（小數點往左移兩位），結果是正規形式。 */
function dividedBy100(value: string): string {
	const [integer = '0', fraction = ''] = value.split('.')
	const padded = integer.padStart(3, '0')
	return canonical(padded.slice(0, -2), padded.slice(-2) + fraction)
}

/**
 * 原文裡的每一個數字。先做 NFKC（全形的數字、百分比符號、逗號、小數點變成半形），再取數字：逗號只在三位一組時當千分位，其他的逗號把數字
 * 分開。數字後面緊接著 `%` 時記成百分比；前面緊接著 `-` 或 `−`（U+2212）時記成可能是負數。
 */
export function numbersIn(raw: string): readonly ExtractedNumber[] {
	const text = raw.normalize('NFKC')
	const found: ExtractedNumber[] = []
	for (const match of text.matchAll(NUMBER_IN_TEXT)) {
		const [whole = '', fraction = ''] = match[0].replaceAll(',', '').split('.')
		const integer = whole === '' ? '0' : whole
		const before = text[match.index - 1]
		found.push({ value: canonical(integer, fraction), percent: text[match.index + match[0].length] === '%', negative: before === '-' || before === '−' })
	}
	return found
}

/**
 * 數值片段的原文有沒有「出現在」一組字面值裡（`literals` 是 {@link linkedLiterals} 給的正規形式）：原文裡的每一個數字都比得到才算；取不出
 * 數字的原文（例如「一萬」）算沒有出現。百分比 x% 和 x、x ÷ 100 都算相同。前面緊接著負號的數字 x 和 x、−x 都算相同：`3-5` 的 `-` 是範圍、
 * `-5` 的是負號，從原文分不出來，而提示只是資訊。單位和幣別不比。
 */
export function numberAppears(raw: string, literals: ReadonlySet<string>): boolean {
	const numbers = numbersIn(raw)
	if (numbers.length === 0) return false
	return numbers.every((number) => {
		const candidates = number.percent ? [number.value, dividedBy100(number.value)] : [number.value]
		return candidates.some(value => literals.has(value) || (number.negative && value !== '0' && literals.has(`-${value}`)))
	})
}

/** 字面值的正規形式（D369 存放時已經是正規形式；這裡再整理一次，繞過服務的檔案也比得到）。不是數值的回 `undefined`。 */
function literalValue(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined
	const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(value)
	if (!match) return undefined
	const magnitude = canonical(match[2]!, match[3] ?? '')
	return match[1] === '-' && magnitude !== '0' ? `-${magnitude}` : magnitude
}

const NUMERIC_LITERAL_TYPES = new Set(['integer', 'decimal', 'money'])

/** 一段存放的運算式或 Predicate 裡 `integer`、`decimal`、`money` 的字面值，收進 `into`。 */
function collectLiterals(value: unknown, into: Set<string>): void {
	if (Array.isArray(value)) {
		for (const item of value) collectLiterals(item, into)
		return
	}
	if (!isRecord(value)) return
	if (isRecord(value.literal) && typeof value.literal.type === 'string' && NUMERIC_LITERAL_TYPES.has(value.literal.type)) {
		const literal = literalValue(value.literal.value)
		if (literal !== undefined) into.add(literal)
		return
	}
	for (const item of Object.values(value)) collectLiterals(item, into)
}

/** 查公式和 Predicate 用的世界（`ExpressionWorld` 的一部分）。 */
export type NormalizationWorld = Readonly<{ definition: (id: string) => Readonly<{ kind: DefinitionKind; element: RuleDefinition; deleted: boolean }> | undefined }>

/**
 * 一條 Rule 的 invariant 錨點「連到的 Predicate」裡的數值字面值（11 §6〔推得：D312、D368、D384、D413〕）：錨點的 `predicate`（可以是別的
 * Rule 的），連同它沿 `{ formula }`、`{ predicate }` 遞移用到的公式和 Predicate，以及錨點的 `assume`。Predicate 不存在、不是 Predicate，
 * 或所在的 Rule 實際上已軟刪除時，這個錨點（連同它的 `assume`）不算，比照 D384。遞移用到的定義不存在或已軟刪除時跳過那一個：那是
 * validate 另外報的錯，沒有東西在檢查它裡面的數值。
 */
export function linkedLiterals(data: Readonly<Record<string, unknown>>, world: NormalizationWorld): ReadonlySet<string> {
	const literals = new Set<string>()
	const seen = new Set<string>()
	const queue: string[] = []
	const scan = (value: unknown, kind: 'expression' | 'predicate') => {
		collectLiterals(value, literals)
		const references: ExpressionReference[] = []
		if (kind === 'predicate') walkPredicate(value, '', { definition: '', references })
		else walkNode(value, '', { definition: '', references })
		for (const reference of references) if (reference.kind === 'formula' || reference.kind === 'predicate') queue.push(reference.target)
	}
	for (const anchor of anchorsOf(data)) {
		if (anchor.kind !== 'invariant' || anchor.predicate === undefined) continue
		const target = world.definition(anchor.predicate)
		if (!target || target.kind !== 'predicate' || target.deleted) continue
		queue.push(anchor.predicate)
		if (anchor.assume !== undefined) scan(anchor.assume, 'predicate')
	}
	while (queue.length > 0) {
		const id = queue.pop()!
		if (seen.has(id)) continue
		seen.add(id)
		const definition = world.definition(id)
		if (!definition || definition.deleted) continue
		if (definition.kind === 'predicate') scan(definition.element.predicate?.predicate, 'predicate')
		else scan(definition.element.formula?.expression, 'expression')
	}
	return literals
}

/**
 * 一條 Rule（存放的內容）的正規化狀態。`world` 用來查 invariant 錨點連到的 Predicate；沒有給時，只有錨點的 Rule 的數值片段都算沒被檢查到。
 */
export function ruleNormalization(data: Readonly<Record<string, unknown>>, world?: NormalizationWorld): RuleNormalization {
	const expression = data[RULE_EXPRESSION_FIELD]
	const structured: NormalizationContent[] = []
	if (Object.hasOwn(data, 'decisionTable')) structured.push('decisionTable')
	if (isRecord(expression) && hasEntries(expression.formulas)) structured.push('formula')
	if (isRecord(expression) && hasEntries(expression.predicates)) structured.push('predicate')
	if (anchorsOf(data).length > 0) structured.push('anchor')
	if (data[NORMALIZATION_NOT_NEEDED_FIELD] === true) return { structured, notNeeded: true }
	if (structured.some(content => content !== 'anchor')) return { structured }
	const numbers = numberFragments(data.statement)
	if (numbers.length === 0) return { structured }
	const literals = world && structured.includes('anchor') ? linkedLiterals(data, world) : new Set<string>()
	const unchecked = literals.size === 0 ? numbers : numbers.filter(raw => !numberAppears(raw, literals))
	return unchecked.length > 0 ? { structured, hint: true, unchecked } : { structured }
}

// ---- 沒有標示的數字（11 §6「沒有標示的數字」〔共識：D413〕〔推得：D402、D413〕） ----

/** 文字片段裡沒有標示的數字（validate 的資訊，建議性診斷；`code` 是實作細節）。 */
export const UNMARKED_NUMBER_CODE = 'semantic.text_number_unmarked'

// 像內部 ID 的字串（和 `fragments.ts` 的 `idLikeTextHints` 同一個樣式）：裡面的數字不重複列。
const UUID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu
// 一段連續的數字：阿拉伯數字（半形、全形），中間的逗號和小數點（半形、全形）、後面的百分比符號算在同一項；單獨的百分比符號也是一項。
const DIGIT = '[0-9０-９]'
const UNMARKED_RUN = new RegExp(`${DIGIT}+(?:[.,．，]${DIGIT}+)*[%％]?|[%％]`, 'gu')

/** 一段文字裡沒有標示的數字，照出現的順序：`start` 是 UTF-16 的位置，`text` 是原文。像內部 ID 的字串裡的數字不列。 */
export function unmarkedNumbers(text: string): readonly Readonly<{ start: number; text: string }>[] {
	const skipped = [...text.matchAll(UUID_LIKE)].map(match => [match.index, match.index + match[0].length] as const)
	const found: { start: number; text: string }[] = []
	for (const match of text.matchAll(UNMARKED_RUN)) {
		if (skipped.some(([from, to]) => match.index >= from && match.index < to)) continue
		found.push({ start: match.index, text: match[0] })
	}
	return found
}

/** 一條 Rule 的 statement 裡沒有標示的數字：有的文字片段各一筆，`fragment` 是片段在 statement 裡的位置。 */
export type UnmarkedNumbers = Readonly<{ fragment: number; numbers: readonly Readonly<{ start: number; text: string }>[] }>

/**
 * 一條 Rule（存放的內容）的 statement 文字片段裡沒有標示的數字。標了「不需要正規化」的 Rule 不列：它不進分母、也不提示，標不標示都不影響
 * 結果（11 §6〔推得：D402、D413〕）。實際上已刪除的 Rule 由呼叫端略過。
 */
export function statementUnmarkedNumbers(data: Readonly<Record<string, unknown>>): readonly UnmarkedNumbers[] {
	if (data[NORMALIZATION_NOT_NEEDED_FIELD] === true || !Array.isArray(data.statement)) return []
	const found: UnmarkedNumbers[] = []
	for (const [fragment, item] of data.statement.entries()) {
		if (!isRecord(item) || typeof item.text !== 'string') continue
		const numbers = unmarkedNumbers(item.text)
		if (numbers.length > 0) found.push({ fragment, numbers })
	}
	return found
}

/** 沒有標示的數字的訊息（英文，和其他診斷一樣）。 */
export function unmarkedNumberMessage(items: readonly Readonly<{ text: string }>[]): string {
	const listed = items.slice(0, 20).map(item => `"${item.text}"`).join(', ')
	return `This text has ${items.length === 1 ? 'a number that is' : `${items.length} numbers that are`} not marked: ${listed}${items.length > 20 ? `, and ${items.length - 20} more` : ''}. Mark a meaningful number as a number fragment ({{number:<text>}}) so the normalization hint can check it, and a number that is not a value (a section, a decision number) as a plain-text fragment ({{plain:<text>}}) (11 §6, D413). This is information only and blocks nothing.`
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

/** 提示的訊息（英文，和其他診斷一樣）：列出沒有被檢查到的數值片段。 */
export function normalizationHintMessage(nodeId: string, unchecked: readonly string[] = []): string {
	const listed = unchecked.slice(0, 20).map(raw => `"${raw}"`).join(', ')
	const numbers = unchecked.length === 0 ? 'a number fragment' : `${unchecked.length === 1 ? 'the number fragment' : 'the number fragments'} ${listed}${unchecked.length > 20 ? `, and ${unchecked.length - 20} more` : ''}`
	return `The statement of the Rule ${nodeId} has ${numbers}, but the Rule has no decision table, formula or Predicate, and no Predicate linked by an invariant anchor holds ${unchecked.length === 1 ? 'that number' : 'those numbers'}, so nothing checks ${unchecked.length === 1 ? 'it' : 'them'}. Write ${unchecked.length === 1 ? 'it' : 'them'} as structured content. Mark the Rule normalizationNotNeeded only if it is not logic; if no format can express it yet, say in notes what is not checked (11 §6, D402, D413). This is information only and blocks nothing.`
}
