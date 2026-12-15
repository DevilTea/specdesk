import { isUuidV7, UUID_V7_PATTERN } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic } from '../../domain/validation'

/**
 * 片段陣列（F-03；21 §2「statement 存成片段陣列」〔共識：D324〕、「片段的形狀」「引用目標」「顯示」〔推得：D258、D280、D321、D324〕、
 * 「MCP 的字串寫法」〔共識：D342〕）。Rule 的 `statement` 和名詞的 `definition` 都用這種格式（11 §2〔共識：D340〕）；Scenario 每一步的
 * `text` 也是（F-06，11 §2〔推得：D324、D331〕），差別在 {@link FragmentRules}：只能引用名詞、只有一行、可以有值的佔位（W-03f）。
 *
 * - **形狀**：每個片段是只有一個欄位的物件，`{ text: <字串> }` 或 `{ ref: <內部 ID> }`。儲存的格式裡沒有任何標記：文字片段裡的
 *   `{{ref:` 只是文字（D324），所以沒有跳脫，也沒有近似標記的規則（D259、D273 不再適用）。
 * - **寫入時正規化**（{@link normalizeFragments}）：相鄰的文字片段合併、空字串的文字片段拿掉；至少要有一段去掉空白後不是空的文字；
 *   一段最多 {@link MAX_FRAGMENT_REFS} 個不同的引用（{@link validateFragments}）。同一個目標可以出現多次，順序就是句子的順序。
 * - **引用目標**：Rule 和名詞（{@link FRAGMENT_REF_TARGET_KINDS}）。目標不存在、種類不對擋 merge，已軟刪除只警告，都是 `validate`
 *   的一般規則（21 §4，D110、D257）；寫入時不檢查目標（D110）。
 * - **讀取的輸出**：引用片段另外帶 `kind`、`key`（名詞）、`display`、`status`（`missing`、`deleted`）（{@link displayFragments}）；
 *   原樣送回時這些欄位被忽略（{@link stripOutputFields}），所以讀到的內容可以直接寫回。
 * - **MCP 的字串寫法**（{@link parseFragmentString}）：只在批次寫入的輸入邊界（`batch.ts`）把字串換成片段，不進儲存格式。
 * - **像內部 ID 的文字**（{@link idLikeTextHints}）：文字片段裡出現像 UUID 的字串時產生提示，不擋寫入（D324）。
 * - **數值片段和純文字片段**（W-08；21 §2「數值片段和純文字片段」〔共識：D413〕）：`{ number: <原文> }` 標出有意義的數值，`{ plain: <原文> }`
 *   標出刻意不是數值的數字。只有 Rule 的 statement 可以有（{@link FragmentRules} 的 `markedText`）；只存作者寫的原文，不和相鄰的片段合併；
 *   顯示字串裡就是原文。用途在正規化覆蓋率（`normalization.ts`）。
 */

export type TextFragment = Readonly<{ text: string }>
export type RefFragment = Readonly<{ ref: string }>
/** 值的佔位（W-03f；11 §2「值的佔位」〔推得：D250、D328〕）：只在 Scenario 的步驟裡，指向這個 Scenario 例子表的欄，匯出時換成那一列的值。 */
export type ValueFragment = Readonly<{ value: string }>
/** 數值片段（W-08，D413）：Rule 的 statement 裡有意義的數值，存作者寫的原文（例如 `10,000`、`2 秒`、`30%`）。 */
export type NumberFragment = Readonly<{ number: string }>
/** 純文字片段（W-08，D413）：Rule 的 statement 裡刻意不是數值的數字（例如 `§7.4`、`D405`、`第 3 點`），存原文。 */
export type PlainFragment = Readonly<{ plain: string }>
export type Fragment = TextFragment | RefFragment | ValueFragment | NumberFragment | PlainFragment

/** 數值片段和純文字片段的欄位名稱（片段只有一個欄位，21 §2）。 */
export const MARKED_TEXT_FIELDS = Object.freeze(['number', 'plain'] as const)
export type MarkedTextField = typeof MARKED_TEXT_FIELDS[number]

/** 引用片段允許的目標種類（21 §2〔推得：D280、D321、D324〕）。 */
export const FRAGMENT_REF_TARGET_KINDS: readonly string[] = Object.freeze(['rule', 'noun'])

/** 衍生索引裡的結構性引用名稱（21 §2）：Rule 的 statement、名詞的 definition、Scenario 的步驟（F-06）。 */
export const STATEMENT_REF_RELATION = 'statement.ref'
export const DEFINITION_REF_RELATION = 'definition.ref'
export const STEP_REF_RELATION = 'step.ref'

/** 一段片段陣列最多幾個不同的引用（21 §2〔推得：D324〕；實作的上限，沿用 P1-05）。 */
export const MAX_FRAGMENT_REFS = 100

/** 讀取時加在引用片段上的輸出欄位；寫入時忽略（21 §2〔推得：D258、D324〕）。 */
export const FRAGMENT_OUTPUT_FIELDS: readonly string[] = Object.freeze(['kind', 'key', 'display', 'status'])

const EXAMPLE = '[{ "text": "…" }, { "ref": "<internal ID>" }]'

/**
 * 片段陣列放在哪裡的差別（F-06、W-03f）：`refTargets` 是訊息裡引用目標的說法；`singleLine` 時文字片段不能有換行字元（Scenario 的步驟匯出後
 * 是一行，11 §2〔推得：D165、D331〕）；`valuePlaceholders` 時接受值的佔位 `{ value: <欄 ID> }`（Scenario 的步驟，11 §2「值的佔位」；指向的欄
 * 存不存在要看例子表，在 `examples.ts` 的 `validateStepValues`）。F-06 的 `semantic.step_value_not_supported` 拿掉。`markedText` 時接受數值片段和
 * 純文字片段（W-08，只有 Rule 的 statement；21 §2〔推得：D413〕）。
 */
export type FragmentRules = Readonly<{ refTargets?: string; singleLine?: boolean; valuePlaceholders?: boolean; markedText?: boolean }>

/** 換行字元（11 §2「一行」的定義：LF、VT、FF、CR、NEL、U+2028、U+2029）。 */
const LINE_BREAK_CHARACTER = /[\n\v\f\r\u0085\u2028\u2029]/u

/**
 * 片段陣列的格式（儲存的格式，也是寫入時的檢查；`stripOutputFields` 已經拿掉讀取的輸出欄位）：`path` 是欄位的 JSON pointer，`field`
 * 是欄位名稱（訊息用）。
 */
export function validateFragments(value: unknown, path: string, field: string, rules: FragmentRules = {}): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	const targets = rules.refTargets ?? 'a Rule or a noun'
	const more = `${rules.valuePlaceholders ? ', or { "value": <examples column ID> }' : ''}${rules.markedText ? ', or { "number": <text> } or { "plain": <text> }' : ''}`
	if (value === undefined) return [{ code: 'semantic.required', path, message: `${field} is required: a list of fragments such as ${EXAMPLE} (21 §2).` }]
	if (!Array.isArray(value)) {
		const hint = typeof value === 'string' ? ' Text with {{ref:…}} is accepted only by the batch write tool (write_semantic_nodes), which turns it into fragments; stored content is always fragments (D324).' : ''
		return [{ code: 'semantic.invalid_value', path, message: `${field} is a list of fragments such as ${EXAMPLE} (21 §2).${hint}` }]
	}
	let wellFormed = true
	let filled = false
	const refs = new Set<string>()
	for (const [index, fragment] of value.entries()) {
		const at = jsonPointer(path, index)
		const marked = isRecord(fragment) ? MARKED_TEXT_FIELDS.find(name => Object.hasOwn(fragment, name)) : undefined
		if (!isRecord(fragment) || Object.keys(fragment).length !== 1) {
			issues.push({ code: 'semantic.invalid_value', path: at, message: `A fragment is an object with one field: { "text": <text> } or { "ref": <internal ID> }${more} (21 §2).` })
			wellFormed = false
		}
		else if (marked !== undefined) {
			const raw = fragment[marked]
			if (!rules.markedText) {
				issues.push({ code: 'semantic.invalid_value', path: at, message: `A ${marked === 'number' ? 'number' : 'plain-text'} fragment ({ "${marked}": <text as written> }) marks a number in a Rule's statement, so only a Rule's statement has one; write it as text here (21 §2, D413).` })
				wellFormed = false
			}
			else if (typeof raw !== 'string') {
				issues.push({ code: 'semantic.invalid_value', path: jsonPointer(at, marked), message: `${marked} is a string: the text as the author wrote it.` })
				wellFormed = false
			}
			else if (isBlankText(raw)) {
				issues.push({ code: 'semantic.invalid_value', path: jsonPointer(at, marked), message: `${marked} holds the text as written, so it has text other than spaces (21 §2, D413).` })
				wellFormed = false
			}
			else if (LINE_BREAK_CHARACTER.test(raw)) {
				issues.push({ code: 'semantic.invalid_value', path: jsonPointer(at, marked), message: `${marked} is a piece of one line: it has no line break (21 §2, D413).` })
				wellFormed = false
			}
		}
		else if (Object.hasOwn(fragment, 'value')) {
			if (!rules.valuePlaceholders) {
				issues.push({ code: 'semantic.invalid_value', path: at, message: 'A value placeholder ({ "value": <column ID> }) is filled from a row of an examples table, so only a Scenario\'s steps have one (11 §2).' })
				wellFormed = false
			}
			else if (!isUuidV7(fragment.value)) {
				issues.push({ code: 'semantic.invalid_id', path: jsonPointer(at, 'value'), message: 'value is the ID (a lowercase UUIDv7) of a column of this Scenario\'s examples table; to name a column by its name, send the text with {{value:<column name>}} to write_semantic_nodes (11 §2).' })
				wellFormed = false
			}
		}
		else if (Object.hasOwn(fragment, 'text')) {
			if (typeof fragment.text !== 'string') {
				issues.push({ code: 'semantic.invalid_value', path: jsonPointer(at, 'text'), message: 'text is a string.' })
				wellFormed = false
			}
			else {
				if (fragment.text.trim() !== '') filled = true
				if (rules.singleLine && LINE_BREAK_CHARACTER.test(fragment.text)) issues.push({ code: 'semantic.invalid_value', path: jsonPointer(at, 'text'), message: `${field} is a single line: a text fragment has no line break (11 §2).` })
			}
		}
		else if (Object.hasOwn(fragment, 'ref')) {
			if (!isUuidV7(fragment.ref)) {
				issues.push({ code: 'semantic.invalid_id', path: jsonPointer(at, 'ref'), message: `ref is the internal ID (a lowercase UUIDv7, D57) of ${targets}; to refer to a noun by its key, send the text with {{ref:<key>}} to write_semantic_nodes (24 §1).` })
				wellFormed = false
			}
			else refs.add(fragment.ref)
		}
		else {
			issues.push({ code: 'semantic.invalid_value', path: at, message: `A fragment is { "text": <text> } or { "ref": <internal ID> }${more}; ${Object.keys(fragment)[0]} is not a fragment field (21 §2).` })
			wellFormed = false
		}
	}
	if (wellFormed && !filled) issues.push({ code: 'semantic.required', path, message: `${field} needs text: at least one text fragment has text other than spaces; references${rules.markedText ? ', number fragments and plain-text fragments' : ''} alone are not a sentence (21 §2).` })
	if (refs.size > MAX_FRAGMENT_REFS) issues.push({ code: 'semantic.too_many_refs', path, message: `${field} refers to ${refs.size} different nodes; it refers to at most ${MAX_FRAGMENT_REFS}.` })
	return issues
}

/**
 * 寫入的輸入裡，引用片段帶的讀取輸出欄位（{@link FRAGMENT_OUTPUT_FIELDS}）拿掉（21 §2：原樣送回時這些欄位被忽略）。不是陣列、不是
 * 引用片段的照原樣，由 {@link validateFragments} 檢查。
 */
export function stripOutputFields(value: unknown): unknown {
	if (!Array.isArray(value)) return value
	return value.map((fragment) => {
		if (!isRecord(fragment) || !Object.hasOwn(fragment, 'ref')) return fragment
		const copy: Record<string, unknown> = { ...fragment }
		for (const field of FRAGMENT_OUTPUT_FIELDS) delete copy[field]
		return copy
	})
}

/** 相鄰的文字片段合併、空字串的文字片段拿掉（21 §2〔推得：D324〕）；引用片段照原樣。數值片段和純文字片段照原文，不和相鄰的片段合併（D413）。 */
export function normalizeFragments(fragments: readonly Fragment[]): readonly Fragment[] {
	const result: Fragment[] = []
	for (const fragment of fragments) {
		if ('ref' in fragment) {
			result.push({ ref: fragment.ref })
			continue
		}
		if ('value' in fragment) {
			result.push({ value: fragment.value })
			continue
		}
		if ('number' in fragment) {
			result.push({ number: fragment.number })
			continue
		}
		if ('plain' in fragment) {
			result.push({ plain: fragment.plain })
			continue
		}
		if (fragment.text === '') continue
		const last = result.at(-1)
		if (last && 'text' in last) result[result.length - 1] = { text: last.text + fragment.text }
		else result.push({ text: fragment.text })
	}
	return result
}

/**
 * 一段片段陣列裡每個不同的引用目標和它第一次出現的位置。格式不對的片段（不是內部 ID、多了欄位）略過：格式錯誤已經在 schema 診斷裡，
 * 不另外當成引用檢查。
 */
export function fragmentRefs(value: unknown): readonly Readonly<{ id: string; index: number }>[] {
	if (!Array.isArray(value)) return []
	const seen = new Set<string>()
	const result: { id: string; index: number }[] = []
	for (const [index, fragment] of value.entries()) {
		if (!isRecord(fragment) || Object.keys(fragment).length !== 1 || !isUuidV7(fragment.ref) || seen.has(fragment.ref)) continue
		seen.add(fragment.ref)
		result.push({ id: fragment.ref, index })
	}
	return result
}

/** 數值片段或純文字片段的原文（不是這兩種片段時是 `undefined`）。 */
export function markedText(fragment: unknown): string | undefined {
	if (!isRecord(fragment)) return undefined
	if (typeof fragment.number === 'string') return fragment.number
	return typeof fragment.plain === 'string' ? fragment.plain : undefined
}

/** 片段陣列的文字接起來（引用不算；搜尋和提示用）：文字片段，以及數值片段和純文字片段的原文（21 §2「顯示」〔推得：D413〕）。 */
export function fragmentsPlainText(value: unknown): string {
	return Array.isArray(value) ? value.map(fragment => isRecord(fragment) && typeof fragment.text === 'string' ? fragment.text : markedText(fragment) ?? '').join('') : ''
}

// ---- 像內部 ID 的文字（21 §2〔共識：D324〕） ----

/** 像 UUID 的字串：8-4-4-4-12 個十六進位數字，不分大小寫和版本（打錯一兩個字的內部 ID 也算）。 */
const UUID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu

/**
 * 文字片段裡像內部 ID 的字串（D324：產生提示，不擋寫入）：每個文字片段一筆，`path` 是那個片段的 `text`。提醒把它改成引用片段，讓
 * 目標刪掉或改掉時有人知道（21 §2 的背景：dogfood 規格裡 statement 直接寫 UUID 的引用沒有被解析）。
 */
export function idLikeTextHints(value: unknown, path: string): readonly Diagnostic[] {
	if (!Array.isArray(value)) return []
	const hints: Diagnostic[] = []
	for (const [index, fragment] of value.entries()) {
		if (!isRecord(fragment) || typeof fragment.text !== 'string') continue
		const found = fragment.text.match(UUID_LIKE)
		if (!found) continue
		const shown = found.slice(0, 3).join(', ') + (found.length > 3 ? `, and ${found.length - 3} more` : '')
		hints.push({ code: 'semantic.text_looks_like_id', path: jsonPointer(jsonPointer(path, index), 'text'), message: `This text contains what looks like an internal ID (${shown}). If it names a Rule or a noun, write it as a reference ({ "ref": <ID> }, or {{ref:<ID>}} in text sent to write_semantic_nodes) so that changing or deleting the target is tracked (D324). This does not block anything.` })
	}
	return hints
}

// ---- MCP 的字串寫法（21 §2〔共識：D342〕〔推得：D250、D341、D342〕） ----

/** 字串裡一個合法標記的目標：內部 ID、同一批的暫時代號，或名詞的 `key`。三種寫法的語法互不重疊。 */
export type StringRef = Readonly<{ type: 'id'; id: string }> | Readonly<{ type: 'alias'; alias: string }> | Readonly<{ type: 'key'; key: string }>

/** 解析後的一段：文字、待解析的引用，或值的佔位（W-03f：`name` 是欄的名稱或欄 ID，例子表換成存放的形式之後才解析）。 */
export type ParsedPiece = Readonly<{ text: string }> | Readonly<{ pending: StringRef }> | Readonly<{ valueName: string }> | NumberFragment | PlainFragment

/** 看起來像標記、但不合法的地方（照文字存，回應附提示）：`start` 是 UTF-16 的位置，`quote` 是原文的開頭。 */
/** 數值片段和純文字片段的原文是不是空的：空白之外，零寬字元也不算文字（它是近似寫法的特徵，21 §2）。 */
function isBlankText(raw: string): boolean {
	return raw.replace(/[\s\u200B-\u200D\u2060\uFEFF]/gu, '') === ''
}

export type LookalikeMarker = Readonly<{ start: number; quote: string; reason: string; marker?: 'number' | 'plain' | 'value' }>

export type ParsedFragmentString = Readonly<{ pieces: readonly ParsedPiece[]; lookalikes: readonly LookalikeMarker[] }>

/**
 * 合法標記的語法：`{{ref:` 接著目標、再接 `}}`，目標裡沒有大括號、最多 {@link MAX_MARKER_CONTENT} 個字元。目標是內部 ID（小寫的
 * UUIDv7）、`tmp:` 代號（`batch.ts` 的 `SEMANTIC_ALIAS_PATTERN`）或名詞的 `key`（`schema.ts` 的 `NOUN_KEY_PATTERN`），三者的語法互不
 * 重疊。限制長度讓解析是線性的：每個 `{{ref:` 最多往後看固定的字元數。
 */
const MAX_MARKER_CONTENT = 128
const MARKER = new RegExp(`\\{\\{ref:([^{}]{0,${MAX_MARKER_CONTENT}})\\}\\}`, 'gu')

const chars = (...codes: number[]) => codes.map(code => String.fromCharCode(code)).join('')
/** 很像標記時夾在中間也算的字元：空白（包括全形空白）和零寬、不可見的格式字元。 */
const SEPARATORS = `\\s${chars(0xAD, 0x180E, 0x200B, 0x200C, 0x200D, 0x200E, 0x200F, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xFEFF)}`
const LIKE = (set: string) => `[${set}][${SEPARATORS}]*`
/** `{{ref:` 和很像它的寫法：大括號（含全形）、`ref`（不分大小寫、含全形）、冒號（含全形和小型的冒號），中間可以夾空白和零寬字元。 */
const OPEN_LIKE = new RegExp(`${LIKE(`{${chars(0xFF5B)}`)}${LIKE(`{${chars(0xFF5B)}`)}${LIKE(`rR${chars(0xFF52, 0xFF32)}`)}${LIKE(`eE${chars(0xFF45, 0xFF25)}`)}${LIKE(`fF${chars(0xFF46, 0xFF26)}`)}[:${chars(0xFF1A, 0xFE13, 0xFE55)}]`, 'gu')
/** 一個英文字母和很像它的寫法：大小寫、全形（全形的英文字母和半形差 0xFEE0）。 */
const letterLike = (letter: string) => LIKE(`${letter}${letter.toUpperCase()}${chars(letter.charCodeAt(0) + 0xFEE0, letter.toUpperCase().charCodeAt(0) + 0xFEE0)}`)
/** `{{<word>:` 和很像它的寫法，規則和 {@link OPEN_LIKE} 相同（W-08：`number`、`plain`；statement 裡的 `value`）。 */
const openLike = (word: string) => new RegExp(`${LIKE(`{${chars(0xFF5B)}`)}${LIKE(`{${chars(0xFF5B)}`)}${[...word].map(letterLike).join('')}[:${chars(0xFF1A, 0xFE13, 0xFE55)}]`, 'gu')
const MARKED_OPEN_LIKE = Object.freeze({ number: openLike('number'), plain: openLike('plain') })
const STATEMENT_VALUE_OPEN_LIKE = openLike('value')

const MAX_QUOTED = 60
function quote(text: string, start: number, end: number): string {
	const raw = text.slice(start, Math.min(end, start + MAX_QUOTED + 1))
	return raw.length > MAX_QUOTED ? `${raw.slice(0, MAX_QUOTED)}…` : raw
}

/**
 * 把 MCP 送來的字串換成片段（D342）。`isAlias`、`isKey` 是 `tmp:` 代號和名詞 `key` 的語法（呼叫端給，避免這裡依賴 `batch.ts`）。
 *
 * - `{{ref:<X>}}` 是標記：`<X>` 是內部 ID、`tmp:` 代號或名詞的 `key` 時換成待解析的引用（解析和找不到時的拒絕在 `batch.ts`）。
 * - **沒有跳脫**：反斜線沒有特別意思。要寫字面的 `{{ref:`，就送片段陣列。
 * - **近似但不合法的寫法照文字存**，記進 `lookalikes`（回應附上提示，不拒絕）：`{{ref:` 之後不是三種目標之一（例如 `{{ref:Order-1}}`、
 *   `{{ref:}}`、全形的英文字母），沒有收尾的 `}}`，以及大小寫不同（`{{REF:`）、中間有空白或零寬字元（`{{ ref:`）、全形的冒號或大括號
 *   的開頭〔推得：D342〕。
 * - 巢狀的寫法（`{{ref:{{ref:<ID>}}}}`）：目標裡不能有大括號，所以裡面那個是標記，外面多出來的 `{{ref:` 和 `}}` 是文字，並附提示。
 * - 文字照原樣，不做 Unicode 正規化；相鄰的標記是相鄰的引用片段。
 * - **數值和純文字的標記**（W-08；21 §2「數值和純文字的標記」〔推得：D342、D413〕）：`markedText` 時（Rule 的 statement）`{{number:<原文>}}`
 *   換成數值片段、`{{plain:<原文>}}` 換成純文字片段；原文照寫的存（前後的空白也留著），不含大括號和換行、去掉前後的空白之後不是空的、
 *   長度上限和 `{{ref:` 相同。近似但不合法的寫法照文字存並附提示。這時 `{{value:` 和很像它的寫法也照文字存並附提示（數值要寫
 *   `{{number:…}}`）。沒有 `markedText` 的位置（名詞的 `definition`、Scenario 的步驟、決策表的 `why`）寫了這兩種標記，合法的也照文字存並附提示。
 */
export function parseFragmentString(text: string, syntax: Readonly<{ isAlias: (value: string) => boolean; isKey: (value: string) => boolean; valueMarkers?: boolean; markedText?: boolean }>): ParsedFragmentString {
	const pieces: ParsedPiece[] = []
	const lookalikes: LookalikeMarker[] = []
	const accepted = new Set<number>()
	let from = 0
	const marker = new RegExp(ANY_MARKER.source, 'gu')
	for (let match = marker.exec(text); match; match = marker.exec(text)) {
		const content = match[2]!
		if (match[1] === 'number' || match[1] === 'plain') {
			// 數值和純文字的標記（W-08）：只有 Rule 的 statement 換成片段；其他位置、原文不合法時照文字存並附提示。
			accepted.add(match.index)
			const reason = !syntax.markedText
				? 'only a Rule\'s statement holds a number or a plain-text fragment'
				: isBlankText(content) ? 'it has no text inside' : LINE_BREAK_CHARACTER.test(content) ? 'the text inside has a line break' : undefined
			if (reason !== undefined) {
				lookalikes.push({ start: match.index, quote: quote(text, match.index, match.index + match[0].length), reason, marker: match[1] })
				continue
			}
			if (match.index > from) pieces.push({ text: text.slice(from, match.index) })
			pieces.push(match[1] === 'number' ? { number: content } : { plain: content })
			from = match.index + match[0].length
			continue
		}
		// `{{value:` 只在 Scenario 的步驟是標記；其他位置照文字（statement 裡另外附提示，見下面）。
		if (match[1] === 'value' && !syntax.valueMarkers) continue
		if (match[1] === 'value') {
			// 值的佔位（W-03f）：欄的名稱（名詞、公式、Predicate 的名稱，`<表>.<輸出>`，或 member 的 `key` 路徑）或欄 ID。
			accepted.add(match.index)
			if (!UUID_V7_PATTERN.test(content) && !VALUE_NAME.test(content)) {
				lookalikes.push({ start: match.index, quote: quote(text, match.index, match.index + match[0].length), reason: 'what it names is not a column name (a name, table.output or a member key path) or a column ID' })
				continue
			}
			if (match.index > from) pieces.push({ text: text.slice(from, match.index) })
			pieces.push({ valueName: content })
			from = match.index + match[0].length
			continue
		}
		const target: StringRef | undefined = UUID_V7_PATTERN.test(content) ? { type: 'id', id: content } : content.startsWith('tmp:') ? (syntax.isAlias(content) ? { type: 'alias', alias: content } : undefined) : syntax.isKey(content) ? { type: 'key', key: content } : undefined
		if (!target) {
			lookalikes.push({ start: match.index, quote: quote(text, match.index, match.index + match[0].length), reason: 'what it names is not an internal ID (a lowercase UUIDv7), a tmp: alias or a noun key (ASCII letters and digits starting with a letter)' })
			accepted.add(match.index)
			continue
		}
		if (match.index > from) pieces.push({ text: text.slice(from, match.index) })
		pieces.push({ pending: target })
		accepted.add(match.index)
		from = match.index + match[0].length
	}
	if (from < text.length) pieces.push({ text: text.slice(from) })
	const opener = new RegExp(OPEN_LIKE.source, OPEN_LIKE.flags)
	for (let match = opener.exec(text); match; match = opener.exec(text)) {
		if (accepted.has(match.index)) continue
		const reason = match[0] === '{{ref:' ? 'it has no closing }} right after an internal ID, a tmp: alias or a noun key' : 'it is not written {{ref: exactly (lowercase, half-width, nothing in between)'
		lookalikes.push({ start: match.index, quote: quote(text, match.index, match.index + match[0].length + 40), reason })
	}
	if (syntax.valueMarkers) {
		const valueOpener = new RegExp(VALUE_OPEN_LIKE.source, VALUE_OPEN_LIKE.flags)
		for (let match = valueOpener.exec(text); match; match = valueOpener.exec(text)) {
			if (accepted.has(match.index)) continue
			lookalikes.push({ start: match.index, quote: quote(text, match.index, match.index + match[0].length + 40), reason: match[0] === '{{value:' ? 'it has no closing }} right after a column name or a column ID' : 'it is not written {{value: exactly (lowercase, nothing in between)' })
		}
	}
	for (const word of MARKED_TEXT_FIELDS) {
		const markedOpener = new RegExp(MARKED_OPEN_LIKE[word].source, MARKED_OPEN_LIKE[word].flags)
		for (let match = markedOpener.exec(text); match; match = markedOpener.exec(text)) {
			if (accepted.has(match.index)) continue
			const reason = !syntax.markedText
				? 'only a Rule\'s statement holds a number or a plain-text fragment'
				: match[0] === `{{${word}:` ? 'it has no closing }} right after the text, or the text has { or } in it or is too long' : `it is not written {{${word}: exactly (lowercase, half-width, nothing in between)`
			lookalikes.push({ start: match.index, quote: quote(text, match.index, match.index + match[0].length + 40), reason, marker: word })
		}
	}
	if (syntax.markedText && !syntax.valueMarkers) {
		// statement 裡的 `{{value:`（21 §2〔推得：D342、D413〕）：它是 Scenario 步驟的值的佔位，在 statement 裡容易寫錯。
		const valueOpener = new RegExp(STATEMENT_VALUE_OPEN_LIKE.source, STATEMENT_VALUE_OPEN_LIKE.flags)
		for (let match = valueOpener.exec(text); match; match = valueOpener.exec(text)) {
			lookalikes.push({ start: match.index, quote: quote(text, match.index, match.index + match[0].length + 40), reason: 'a value placeholder goes only in a Scenario step', marker: 'value' })
		}
	}
	lookalikes.sort((left, right) => left.start - right.start)
	return { pieces, lookalikes }
}

/**
 * `{{ref:…}}`、`{{value:…}}`（W-03f，只有 Scenario 的步驟）、`{{number:…}}` 和 `{{plain:…}}`（W-08，只有 Rule 的 statement）一起掃，標記照
 * 出現的順序換成片段。標記的內容沒有大括號，所以一種標記不會包住另一種：一起掃不改變 `{{ref:…}}` 的解析。
 */
const ANY_MARKER = new RegExp(`\\{\\{(ref|value|number|plain):([^{}]{0,${MAX_MARKER_CONTENT}})\\}\\}`, 'gu')
/** 值的佔位的欄名稱：名稱，或以 `.` 連接的名稱（`<表>.<輸出>`、member 的 `key` 路徑）。 */
const VALUE_NAME = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*$/u
/** 很像 `{{value:` 的寫法：大小寫不同、中間有空白。 */
const VALUE_OPEN_LIKE = /\{\s*\{\s*value\s*:/giu

/** 一段字串裡不同的合法標記有幾個（批次寫入的目標總數上限用；和 {@link parseFragmentString} 同一個語法）。 */
export function markerCount(text: string): number {
	const found = new Set<string>()
	const marker = new RegExp(MARKER.source, MARKER.flags)
	for (let match = marker.exec(text); match; match = marker.exec(text)) found.add(match[1]!)
	return found.size
}

/** 近似標記的提示訊息（回應的診斷；D342）。 */
export function lookalikeMessage(item: LookalikeMarker): string {
	if (item.marker === 'value') return `"${item.quote}" at character ${item.start} looks like a value placeholder (${item.reason}), so it was kept as text. To mark a meaningful number in a Rule's statement write {{number:<text as written>}}; a number that is not a value (a section or decision number) is {{plain:<text as written>}} (D413).`
	if (item.marker) return `"${item.quote}" at character ${item.start} looks like a ${item.marker === 'number' ? 'number' : 'plain-text'} marker but is not one (${item.reason}), so it was kept as text. In a Rule's statement {{number:<text as written>}} marks a meaningful number and {{plain:<text as written>}} marks a number that is not a value; the text has no braces or line break and is not blank. To keep {{${item.marker}: as literal text, send fragments instead (D342, D413).`
	return `"${item.quote}" at character ${item.start} looks like a reference but is not one (${item.reason}), so it was kept as text. A reference in text is {{ref:<internal ID>}}, {{ref:tmp:<alias>}} or {{ref:<noun key>}}; to keep {{ref: as literal text, send fragments instead (D342).`
}

// ---- 讀取時的顯示（21 §2〔推得：D258、D324〕） ----

/** 引用的狀態旗標（21 §2〔推得：D258〕）：Workbench 翻成「不存在」「已刪除」。 */
export type RefStatus = 'missing' | 'deleted'

/**
 * 引用目標的顯示內容：`kind` 是目標的種類（不存在時沒有），`key` 是名詞的 `key`，`display` 是顯示文字，`status` 是旗標（正常時沒有）。
 */
export type RefDisplay = Readonly<{ kind?: string; key?: string; display: string; status?: RefStatus }>

/** 讀取輸出的引用片段：`ref` 加上 {@link RefDisplay}。 */
export type DisplayedRefFragment = RefFragment & RefDisplay
export type DisplayedFragment = TextFragment | DisplayedRefFragment | ValueFragment | NumberFragment | PlainFragment

/**
 * 片段陣列的顯示（D258）：文字照原樣，引用換成目標的顯示文字；回傳顯示字串和帶輸出欄位的片段。顯示字串不帶狀態的字樣，狀態在片段
 * 的 `status`（21 §2〔推得：D258〕：API 回傳旗標，由 Workbench 翻譯）。格式不對的片段（繞過服務的檔案）略過。值的佔位（W-03f）在顯示字串裡
 * 寫成 `valueText` 給的文字（預設 `{{value:<欄 ID>}}`；讀取給欄的名稱，Gherkin 匯出給這一列的值），片段照存放的原樣。數值片段和純文字片段
 * （W-08）在顯示字串裡就是原文，片段照存放的原樣、不加輸出欄位：標不標示，顯示字串都相同（21 §2「顯示」〔推得：D258、D324、D413〕）。
 */
export function displayFragments(value: unknown, resolve: (id: string) => RefDisplay, valueText: (column: string) => string = column => `{{value:${column}}}`): Readonly<{ text: string; fragments: readonly DisplayedFragment[] }> {
	if (!Array.isArray(value)) return { text: '', fragments: [] }
	let text = ''
	const fragments: DisplayedFragment[] = []
	for (const fragment of value) {
		if (!isRecord(fragment)) continue
		if (typeof fragment.text === 'string') {
			text += fragment.text
			fragments.push({ text: fragment.text })
		}
		else if (typeof fragment.ref === 'string') {
			const shown = resolve(fragment.ref)
			text += shown.display
			fragments.push({ ref: fragment.ref, ...shown })
		}
		else if (typeof fragment.value === 'string') {
			text += valueText(fragment.value)
			fragments.push({ value: fragment.value })
		}
		else if (typeof fragment.number === 'string') {
			text += fragment.number
			fragments.push({ number: fragment.number })
		}
		else if (typeof fragment.plain === 'string') {
			text += fragment.plain
			fragments.push({ plain: fragment.plain })
		}
	}
	return { text, fragments }
}

/** 顯示文字的第一行最多幾個字（字素叢集）；超過時截短並加上 `…`。實作的數值，不是規格（D258）。 */
export const REF_LABEL_LENGTH = 80

const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * Rule 被引用時的顯示文字（D258）：目標 statement 顯示字串的第一行，去掉前後空白，超過 {@link REF_LABEL_LENGTH} 個字素叢集時截短。
 * 裡面的 Rule 引用不再展開，顯示成「…」；名詞引用照樣顯示 `title`（`nounTitle`，不存在時是 ID）。只算到第一行或長度上限為止，
 * 不讀用不到的名詞。
 */
export function ruleLabel(statement: unknown, refKind: (id: string) => string | undefined, nounTitle: (id: string) => string): string {
	if (!Array.isArray(statement)) return ''
	let buffer = ''
	for (const fragment of statement) {
		if (!isRecord(fragment)) continue
		if (typeof fragment.text === 'string') buffer += fragment.text
		else if (typeof fragment.ref === 'string') buffer += refKind(fragment.ref) === 'noun' ? nounTitle(fragment.ref) : '…'
		// 數值片段和純文字片段（W-08）：被引用時的第一行也照原文（21 §2「顯示」〔推得：D258、D413〕）。
		else buffer += markedText(fragment) ?? ''
		const start = buffer.search(/\S/u)
		if (start < 0) continue
		const rest = buffer.slice(start)
		const broken = LINE_BREAK.exec(rest)
		if (broken) return truncate(rest.slice(0, broken.index))
		if (graphemeCount(rest) > REF_LABEL_LENGTH) return truncate(rest)
	}
	return truncate(buffer)
}

function graphemeCount(text: string): number {
	const segments = graphemes.segment(text)[Symbol.iterator]()
	let count = 0
	while (count <= REF_LABEL_LENGTH && !segments.next().done) count += 1
	return count
}

function truncate(text: string): string {
	const trimmed = text.trim()
	let count = 0
	for (const segment of graphemes.segment(trimmed)) {
		if (count === REF_LABEL_LENGTH) return `${trimmed.slice(0, segment.index).trimEnd()}…`
		count += 1
	}
	return trimmed
}
