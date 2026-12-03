import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'

/**
 * Rule、Clause 之間的文字引用（P1-05；21 §2〔共識：D243、D250、D258、D259〕，24 §1 的暫時代號）。
 *
 * - statement 裡用 `{{ref:<內部 ID>}}` 標記引用另一條 Rule 或 Clause（D243）。寫入工具把標記解析出來，當成結構性引用存放和檢查：
 *   不是新的關係，只是內容的一部分（D95、D250）。只有 Rule、Clause 的 `statement` 會解析（21 §2 的表格），其他文字欄位（title、
 *   summary、步驟文字、`notes`）裡的同樣寫法只是文字。
 * - **寫法**：沒有跳脫的 `{{ref:` 是標記的開頭，接到後面第一個 `}}` 為止；中間要是內部 ID（小寫的 UUIDv7，D57）。中間不是內部 ID、
 *   或沒有收尾的 `}}`，寫入時拒絕（`semantic.invalid_text_ref`，21 §2〔共識：D259〕：打錯的引用不能默默失去追蹤）。批次寫入的
 *   暫時代號 `{{ref:tmp:…}}` 在內容檢查之前換成 ID（24 §1，`batch.ts`），寫進檔案的一律是內部 ID。
 * - **很像標記的寫法也拒絕**〔推得：D259〕：大小寫不同（`{{REF:`、`{{Ref:`）、中間有空白或零寬字元（`{{ ref:`、`{` 和 `ref` 之間的
 *   U+200B 這類字元）、全形的冒號（`{{ref：`）或大括號（`｛｛ref:`）、全形的 `ref`。這些都不是標記，寫入時一樣回
 *   `semantic.invalid_text_ref`；要寫成字面文字時照下面的跳脫規則。
 * - **跳脫**（D259）：`\{{ref:` 是字面文字，不是標記。只有緊接在 `{{ref:`（或上面很像標記的寫法）前面的反斜線有特別意思：`2n` 個
 *   顯示成 `n` 個反斜線，奇數個時最後一個跳脫它〔推得：D259〕。所以字面的「反斜線加引用」寫成 `\\{{ref:<ID>}}`，字面的 `\{{ref:`
 *   寫成 `\\\{{ref:`；其他地方的反斜線照原樣。儲存的是原文，跳脫只在顯示時處理（{@link renderTextRefs}）。
 * - **數量上限**：一段 statement 最多 {@link MAX_TEXT_REFS} 個不同的引用，超過時寫入拒絕（`semantic.too_many_text_refs`）；批次寫入
 *   另外把引用算進一批的目標總數（`batch.ts`）。讀取時解析每個目標的成本因此有上限。數字是實作的上限，不是規格。
 * - **讀取時的顯示**（D250、D258）：標記換成目標 statement 的第一行（截短、裡面的引用不再展開），目標已軟刪除時照樣顯示並加上標示，
 *   不存在時顯示 ID 並標成不存在。讀取回應的 `data.statement` 保留原文供寫回，顯示另外放（`reads.ts`）。
 * - **進衍生索引**（`index-contributors.ts`）：每條 Rule、Clause 對每個不同的目標一筆結構性引用（{@link TEXT_REF_RELATION}，
 *   位置是 `/<rules|clauses>/<i>/statement`），允許的目標種類是 Rule、Clause（{@link TEXT_REF_TARGET_KINDS}）。目標不存在擋
 *   merge、已軟刪除只警告、種類不對擋 merge、來源已軟刪除時只警告，都由 `validate` 的一般規則處理（21 §4，D110、D257）。同一個目標
 *   在 statement 裡出現幾次、順序如何，都只是文字：statement 整段算進節點的 digest（P1-13），所以引用的順序不必另外當成集合登記。
 * - **Impact**：引用方受影響（21 §5〔推得：D147、D243〕），透過索引的反向查詢自動算進去，`workspace-impact.ts` 不用改。
 */

/** 文字引用在衍生索引裡的名稱（結構性引用，21 §2）。 */
export const TEXT_REF_RELATION = 'statement.ref'

/** 文字引用允許的目標種類：Rule、Clause（21 §2〔共識：D250〕的表格）。 */
export const TEXT_REF_TARGET_KINDS: readonly string[] = Object.freeze(['rule', 'clause'])

/** 一段 statement 最多幾個不同的引用（見檔頭）。 */
export const MAX_TEXT_REFS = 100

const OPEN = '{{ref:'
const CLOSE = '}}'

const chars = (...codes: number[]) => codes.map(code => String.fromCharCode(code)).join('')
/** 很像標記時夾在中間也算的字元：空白（`\s`，包括全形空白）和零寬、不可見的格式字元。 */
const SEPARATORS = `\\s${chars(0xAD, 0x180E, 0x200B, 0x200C, 0x200D, 0x200E, 0x200F, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xFEFF)}`
const LIKE = (set: string) => `[${set}][${SEPARATORS}]*`
/** `{{ref:` 和很像它的寫法：大括號（含全形）、`ref`（不分大小寫、含全形）、冒號（含全形和小型的冒號），中間可以夾空白和零寬字元。 */
const OPEN_LIKE = new RegExp(`${LIKE(`{${chars(0xFF5B)}`)}${LIKE(`{${chars(0xFF5B)}`)}${LIKE(`rR${chars(0xFF52, 0xFF32)}`)}${LIKE(`eE${chars(0xFF45, 0xFF25)}`)}${LIKE(`fF${chars(0xFF46, 0xFF26)}`)}[:${chars(0xFF1A, 0xFE13, 0xFE55)}]`, 'gu')
const LINE_BREAK = new RegExp(`[${chars(0x0A, 0x0B, 0x0C, 0x0D, 0x85, 0x2028, 0x2029)}]`, 'u')

/** 文字裡的一個 `{{ref:…}}`：`start`、`end` 是在文字裡的位置（UTF-16），`content` 是中間的部分；沒有收尾的 `}}` 時 `content` 是 undefined。 */
export type TextRefMarker = Readonly<{ start: number; end: number; content: string | undefined }>

/**
 * 文字裡每一處 `{{ref:` 或很像它的寫法：`backslashes` 是緊接在前面的反斜線數。奇數時最後一個反斜線跳脫了它（`literal`，字面文字）；
 * 偶數時，`{{ref:` 是標記（`marker`），很像的寫法是 `near`（寫入時拒絕）。`start`、`end` 不含前面的反斜線。
 */
type Occurrence = Readonly<
	| { type: 'literal'; backslashes: number; start: number; end: number }
	| { type: 'near'; backslashes: number; start: number; end: number }
	| { type: 'marker'; backslashes: number; start: number; end: number; marker: TextRefMarker }
>

function occurrences(text: string): readonly Occurrence[] {
	const found: Occurrence[] = []
	const pattern = new RegExp(OPEN_LIKE.source, OPEN_LIKE.flags)
	let from = 0
	for (;;) {
		pattern.lastIndex = from
		const match = pattern.exec(text)
		if (!match) return found
		const start = match.index
		const opened = start + match[0].length
		let backslashes = 0
		while (start - backslashes - 1 >= from && text[start - backslashes - 1] === '\\') backslashes += 1
		if (backslashes % 2 === 1 || match[0] !== OPEN) {
			found.push({ type: backslashes % 2 === 1 ? 'literal' : 'near', backslashes, start, end: opened })
			from = opened
			continue
		}
		const close = text.indexOf(CLOSE, opened)
		const end = close < 0 ? text.length : close + CLOSE.length
		found.push({ type: 'marker', backslashes, start, end, marker: { start, end, content: close < 0 ? undefined : text.slice(opened, close) } })
		if (close < 0) return found
		from = end
	}
}

/** 依序找出文字裡所有的 `{{ref:…}}` 標記（跳脫的和很像標記的寫法不算，見檔頭）。 */
export function textRefMarkers(text: string): readonly TextRefMarker[] {
	return occurrences(text).flatMap(item => item.type === 'marker' ? [item.marker] : [])
}

/** 文字裡引用的內部 ID，依第一次出現的順序、不重複；不合法的標記不列（寫入時已經拒絕，繞過服務的檔案由 schema 診斷報出）。 */
export function textRefIds(text: string): readonly string[] {
	const ids = new Set<string>()
	for (const marker of textRefMarkers(text)) if (marker.content !== undefined && isUuidV7(marker.content)) ids.add(marker.content)
	return [...ids]
}

/** 文字裡不同的標記內容有幾個（包括暫時代號和寫錯的；批次寫入算進目標總數）。 */
export function textRefCount(text: string): number {
	return new Set(textRefMarkers(text).map(marker => marker.content ?? '')).size
}

const MAX_QUOTED = 60

function quote(text: string, start: number, end: number): string {
	const raw = text.slice(start, end)
	return raw.length > MAX_QUOTED ? `${raw.slice(0, MAX_QUOTED)}…` : raw
}

const HINT = 'A reference in a statement is {{ref:<internal ID>}} (D243); a tmp: alias works only inside one batch write (24 §1); write a backslash before it, as in \\{{ref:, for the literal text (D259).'

/**
 * 文字裡不合法的 `{{ref:…}}`、很像標記的寫法，以及超過 {@link MAX_TEXT_REFS} 個不同的引用（寫入時拒絕，11 §2、D259）；`path` 是這段
 * 文字的 JSON pointer。每個不合法的標記一筆。
 */
export function textRefIssues(text: string, path: string): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	for (const item of occurrences(text)) {
		if (item.type === 'literal') continue
		if (item.type === 'near') {
			issues.push({ code: 'semantic.invalid_text_ref', path, message: `"${quote(text, item.start, item.end)}" at character ${item.start} looks like a reference but is not written {{ref: exactly (lowercase, half-width, nothing in between). ${HINT}` })
			continue
		}
		const { content } = item.marker
		if (content !== undefined && isUuidV7(content)) continue
		const reason = content === undefined ? 'it has no closing }}' : 'what it names is not an internal ID (a lowercase UUIDv7, D57)'
		issues.push({ code: 'semantic.invalid_text_ref', path, message: `"${quote(text, item.start, item.end)}" at character ${item.start} is not a valid reference: ${reason}. ${HINT}` })
	}
	const count = textRefIds(text).length
	if (count > MAX_TEXT_REFS) issues.push({ code: 'semantic.too_many_text_refs', path, message: `This statement refers to ${count} different Rules or Clauses; a statement refers to at most ${MAX_TEXT_REFS}.` })
	return issues
}

/**
 * 把文字裡 `{{ref:tmp:…}}` 的暫時代號換掉（24 §1）：`resolve` 回傳代號的 ID；沒有定義時回傳 undefined，標記照原樣留著（呼叫端記下
 * 錯誤、整批拒絕）。其他標記和文字不變。
 */
export function replaceTextRefAliases(text: string, resolve: (alias: string) => string | undefined): string {
	let result = ''
	let from = 0
	for (const marker of textRefMarkers(text)) {
		if (marker.content === undefined || !marker.content.startsWith('tmp:')) continue
		const id = resolve(marker.content)
		if (id === undefined) continue
		result += `${text.slice(from, marker.start)}${OPEN}${id}${CLOSE}`
		from = marker.end
	}
	return from === 0 ? text : result + text.slice(from)
}

// ---- 讀取時的顯示（21 §2〔共識：D250、D258〕） ----

/** 引用目標的顯示內容：`label` 是 Rule、Clause statement 的第一行（{@link statementLabel}）；`deleted` 包括所在的資源已軟刪除。 */
export type TextRefTarget = Readonly<{ kind: string; label: string; deleted: boolean }>

/** 一個引用在讀取回應裡的樣子：`missing` 時目標不存在，`label` 是 ID、沒有 `kind`。 */
export type TextRefDisplay = Readonly<{ id: string; kind?: string; label: string; deleted: boolean; missing: boolean }>

/** 一段 statement 的顯示：`text` 是換好的文字，`references` 是不重複的引用，依第一次出現的順序。 */
export type TextRefRendering = Readonly<{ text: string; references: readonly TextRefDisplay[] }>

/** 顯示用的 statement 第一行最多幾個字（字素叢集）；超過時截短並加上 `…`。實作的數值，不是規格。 */
export const TEXT_REF_LABEL_LENGTH = 80

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * 目標的顯示文字（D258）：statement 的第一行，去掉前後空白，超過 {@link TEXT_REF_LABEL_LENGTH} 個字素叢集時截短。裡面的引用不再展開，
 * 照原本的寫法留著；截斷點落在一個 `{{ref:…}}`（或跳脫、很像標記的寫法）中間時，改在它前面截斷，不留下半個標記。
 */
export function statementLabel(statement: string): string {
	const first = statement.trim().split(LINE_BREAK)[0]!.trim()
	let count = 0
	let cut: number | undefined
	for (const segment of graphemes.segment(first)) {
		if (count === TEXT_REF_LABEL_LENGTH) {
			cut = segment.index
			break
		}
		count += 1
	}
	if (cut === undefined) return first
	for (const item of occurrences(first)) {
		const start = item.start - item.backslashes
		if (start < cut && cut < item.end) cut = start
	}
	return `${first.slice(0, cut).trimEnd()}…`
}

/**
 * 把 statement 換成顯示的文字（21 §2〔共識：D250、D258、D259〕）：
 * - 標記換成目標的 label；目標已軟刪除時後面加 ` (deleted)`；目標不存在時顯示 ID，後面加 ` (missing)`〔推得：D250、D258〕。是否刪除、
 *   不存在另外在 `references` 裡，Workbench 照它顯示自己語言的標示。
 * - 跳脫（D259）：`{{ref:`（或很像它的寫法）前面的 2n 個反斜線顯示成 n 個；奇數個時最後一個跳脫它，顯示成字面文字。其他地方的
 *   反斜線照原樣。
 * - 寫錯的標記和很像標記的寫法（只會出現在繞過服務的檔案裡）照原樣留著，不列在 `references`。
 */
export function renderTextRefs(text: string, resolve: (id: string) => TextRefTarget | undefined): TextRefRendering {
	const references = new Map<string, TextRefDisplay>()
	let result = ''
	let from = 0
	for (const item of occurrences(text)) {
		result += text.slice(from, item.start - item.backslashes) + '\\'.repeat(Math.floor(item.backslashes / 2))
		from = item.end
		const content = item.type === 'marker' ? item.marker.content : undefined
		if (content === undefined || !isUuidV7(content)) {
			result += text.slice(item.start, item.end)
			continue
		}
		let display = references.get(content)
		if (!display) {
			const target = resolve(content)
			display = target ? { id: content, kind: target.kind, label: target.label, deleted: target.deleted, missing: false } : { id: content, label: content, deleted: false, missing: true }
			references.set(content, display)
		}
		result += display.missing ? `${display.label} (missing)` : display.deleted ? `${display.label} (deleted)` : display.label
	}
	return { text: result + text.slice(from), references: [...references.values()] }
}

/** 文字裡有沒有需要換的東西（標記、跳脫或很像標記的寫法）；沒有時顯示和原文相同。 */
export function hasTextRefSyntax(text: string): boolean {
	return occurrences(text).length > 0
}
