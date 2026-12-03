import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'

/**
 * Rule、Clause 之間的文字引用（P1-05；21 §2〔共識：D243、D250〕，24 §1 的暫時代號）。
 *
 * - statement 裡用 `{{ref:<內部 ID>}}` 標記引用另一條 Rule 或 Clause（D243）。寫入工具把標記解析出來，當成結構性引用存放和檢查：
 *   不是新的關係，只是內容的一部分（D95、D250）。只有 Rule、Clause 的 `statement` 會解析（21 §2 的表格），其他文字欄位（title、
 *   summary、步驟文字、`notes`）裡的同樣寫法只是文字。
 * - **寫法**：沒有跳脫的 `{{ref:` 是標記的開頭，接到後面第一個 `}}` 為止；中間要是內部 ID（小寫的 UUIDv7，D57）。中間不是內部 ID、
 *   或沒有收尾的 `}}`，寫入時拒絕（`semantic.invalid_text_ref`，21 §2〔共識：D259〕：打錯的引用不能默默失去追蹤）。批次寫入的
 *   暫時代號 `{{ref:tmp:…}}` 在內容檢查之前換成 ID（24 §1，`batch.ts`），寫進檔案的一律是內部 ID。
 * - **跳脫**（D259）：`\{{ref:` 是字面文字，不是標記。只有緊接在 `{{ref:` 前面的反斜線有特別意思：`2n` 個顯示成 `n` 個反斜線，
 *   奇數個時最後一個跳脫 `{{ref:`。所以字面的「反斜線加引用」寫成 `\\{{ref:<ID>}}`，字面的 `\{{ref:` 寫成 `\\\{{ref:`；其他地方的
 *   反斜線照原樣（〔推得：D259〕）。儲存的是原文，跳脫只在顯示時處理（{@link renderTextRefs}）。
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

const OPEN = '{{ref:'
const CLOSE = '}}'

/** 文字裡的一個 `{{ref:…}}`：`start`、`end` 是在文字裡的位置（UTF-16），`content` 是中間的部分；沒有收尾的 `}}` 時 `content` 是 undefined。 */
export type TextRefMarker = Readonly<{ start: number; end: number; content: string | undefined }>

/**
 * 文字裡每一處 `{{ref:`：`backslashes` 是緊接在前面的反斜線數；奇數時最後一個反斜線跳脫了它（字面文字，`escaped`），偶數時是標記，
 * `marker` 是那個標記（見檔頭的「跳脫」）。
 */
type Occurrence = Readonly<{ backslashes: number; escaped: true; start: number } | { backslashes: number; escaped: false; marker: TextRefMarker }>

function occurrences(text: string): readonly Occurrence[] {
	const found: Occurrence[] = []
	let from = 0
	for (;;) {
		const start = text.indexOf(OPEN, from)
		if (start < 0) return found
		let backslashes = 0
		while (start - backslashes - 1 >= from && text[start - backslashes - 1] === '\\') backslashes += 1
		if (backslashes % 2 === 1) {
			found.push({ backslashes, escaped: true, start })
			from = start + OPEN.length
			continue
		}
		const close = text.indexOf(CLOSE, start + OPEN.length)
		if (close < 0) {
			found.push({ backslashes, escaped: false, marker: { start, end: text.length, content: undefined } })
			return found
		}
		found.push({ backslashes, escaped: false, marker: { start, end: close + CLOSE.length, content: text.slice(start + OPEN.length, close) } })
		from = close + CLOSE.length
	}
}

/** 依序找出文字裡所有的 `{{ref:…}}` 標記（跳脫的 `\{{ref:` 不算，見檔頭的寫法）。 */
export function textRefMarkers(text: string): readonly TextRefMarker[] {
	return occurrences(text).flatMap(item => item.escaped ? [] : [item.marker])
}

/** 文字裡引用的內部 ID，依第一次出現的順序、不重複；不合法的標記不列（寫入時已經拒絕，繞過服務的檔案由 schema 診斷報出）。 */
export function textRefIds(text: string): readonly string[] {
	const ids = new Set<string>()
	for (const marker of textRefMarkers(text)) if (marker.content !== undefined && isUuidV7(marker.content)) ids.add(marker.content)
	return [...ids]
}

const MAX_QUOTED = 60

function quote(text: string, marker: TextRefMarker): string {
	const raw = text.slice(marker.start, marker.end)
	return raw.length > MAX_QUOTED ? `${raw.slice(0, MAX_QUOTED)}…` : raw
}

/** 文字裡不合法的 `{{ref:…}}`（寫入時拒絕，11 §2）；`path` 是這段文字的 JSON pointer。每個不合法的標記一筆。 */
export function textRefIssues(text: string, path: string): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	for (const marker of textRefMarkers(text)) {
		if (marker.content !== undefined && isUuidV7(marker.content)) continue
		const reason = marker.content === undefined ? 'it has no closing }}' : 'what it names is not an internal ID (a lowercase UUIDv7, D57)'
		issues.push({ code: 'semantic.invalid_text_ref', path, message: `"${quote(text, marker)}" at character ${marker.start} is not a valid reference: ${reason}. A reference in a statement is {{ref:<internal ID>}} (D243); a tmp: alias works only inside one batch write (24 §1); write \\{{ref: for the literal text (D259).` })
	}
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

/** 顯示用的 statement 第一行最多幾個字（Unicode code point）；超過時截短並加上 `…`。實作的數值，不是規格。 */
export const TEXT_REF_LABEL_LENGTH = 80

/**
 * 目標的顯示文字（D258）：statement 的第一行，去掉前後空白，超過 {@link TEXT_REF_LABEL_LENGTH} 個字時截短。裡面的引用不再展開，
 * 照原本的寫法留著。
 */
export function statementLabel(statement: string): string {
	const first = statement.trim().split(/[\n\v\f\r\u0085\u2028\u2029]/u)[0]!.trim()
	const chars = [...first]
	return chars.length > TEXT_REF_LABEL_LENGTH ? `${chars.slice(0, TEXT_REF_LABEL_LENGTH).join('')}…` : first
}

/**
 * 把 statement 換成顯示的文字（21 §2〔共識：D250、D258、D259〕）：
 * - 標記換成目標的 label；目標已軟刪除時後面加 ` (deleted)`；目標不存在時顯示 ID，後面加 ` (missing)`〔推得：D250、D258〕。是否刪除、
 *   不存在另外在 `references` 裡，Workbench 照它顯示自己語言的標示。
 * - 跳脫（D259）：`{{ref:` 前面的 2n 個反斜線顯示成 n 個；奇數個時最後一個跳脫 `{{ref:`，顯示成字面文字。其他地方的反斜線照原樣。
 * - 寫錯的標記（只會出現在繞過服務的檔案裡）照原樣留著，不列在 `references`。
 */
export function renderTextRefs(text: string, resolve: (id: string) => TextRefTarget | undefined): TextRefRendering {
	const references = new Map<string, TextRefDisplay>()
	let result = ''
	let from = 0
	for (const item of occurrences(text)) {
		const start = item.escaped ? item.start : item.marker.start
		result += text.slice(from, start - item.backslashes) + '\\'.repeat(Math.floor(item.backslashes / 2))
		if (item.escaped) {
			result += OPEN
			from = start + OPEN.length
			continue
		}
		const { content, end } = item.marker
		from = end
		if (content === undefined || !isUuidV7(content)) {
			result += text.slice(start, end)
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

/** 文字裡有沒有需要換的東西（標記或跳脫）；沒有時顯示和原文相同。 */
export function hasTextRefSyntax(text: string): boolean {
	return text.includes(OPEN)
}
