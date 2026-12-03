import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'

/**
 * Rule、Clause 之間的文字引用（P1-05；21 §2〔共識：D243、D250〕，24 §1 的暫時代號）。
 *
 * - statement 裡用 `{{ref:<內部 ID>}}` 標記引用另一條 Rule 或 Clause（D243）。寫入工具把標記解析出來，當成結構性引用存放和檢查：
 *   不是新的關係，只是內容的一部分（D95、D250）。只有 Rule、Clause 的 `statement` 會解析（21 §2 的表格），其他文字欄位（title、
 *   summary、步驟文字、`notes`）裡的同樣寫法只是文字。
 * - **寫法**：`{{ref:` 一律是標記的開頭，接到後面第一個 `}}` 為止；中間要是內部 ID（小寫的 UUIDv7，D57）。中間不是內部 ID、或
 *   沒有收尾的 `}}`，是資源本身就看得出來、和其他資源無關的錯誤，寫入時拒絕（11 §2〔推得：D57、D243、D250〕；和關係目標寫成
 *   不是 UUIDv7 的 ID 一樣）。批次寫入的暫時代號 `{{ref:tmp:…}}` 在內容檢查之前換成 ID（24 §1，`batch.ts`），寫進檔案的一律
 *   是內部 ID。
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

/** 依序找出文字裡所有的 `{{ref:…}}`（見檔頭的寫法）。 */
export function textRefMarkers(text: string): readonly TextRefMarker[] {
	const markers: TextRefMarker[] = []
	let from = 0
	for (;;) {
		const start = text.indexOf(OPEN, from)
		if (start < 0) return markers
		const close = text.indexOf(CLOSE, start + OPEN.length)
		if (close < 0) {
			markers.push({ start, end: text.length, content: undefined })
			return markers
		}
		markers.push({ start, end: close + CLOSE.length, content: text.slice(start + OPEN.length, close) })
		from = close + CLOSE.length
	}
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
		issues.push({ code: 'semantic.invalid_text_ref', path, message: `"${quote(text, marker)}" at character ${marker.start} is not a valid reference: ${reason}. A reference in a statement is {{ref:<internal ID>}} (D243); a tmp: alias works only inside one batch write (24 §1).` })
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
