/**
 * 變更集頁的主題和範例資料面板（P1-27；10 §2–§4、19 §4、D142）用的純函式。內容都是 Agent 寫的資料：這裡只整理成要顯示的形狀，
 * 不產生 HTML。
 */

/** 範例資料的 JSON 最多顯示多少字元。值最多是 2 MiB 的檔案（19 §4），整份放進畫面會讓頁面卡住，超過時只顯示開頭並說明。 */
export const FIXTURE_JSON_DISPLAY_LIMIT = 100_000

export type JsonDisplay = Readonly<{
	/** 要顯示的文字：縮排兩格的 JSON，超過上限時是開頭的部分。 */
	text: string
	/** 整份 JSON 的字元數（UTF-16 code unit，和 `text.length` 同一個單位）。 */
	total: number
	/** 是否只顯示了開頭。 */
	truncated: boolean
}>

/**
 * 範例資料的值排成縮排的 JSON；超過 `limit` 個字元時只留開頭，盡量切在換行的地方（不切在一行的中間），也不切開代理對
 * （surrogate pair），免得結尾出現半個字。
 */
export function jsonDisplay(value: unknown, limit = FIXTURE_JSON_DISPLAY_LIMIT): JsonDisplay {
	const full = JSON.stringify(value, null, 2) ?? String(value)
	if (full.length <= limit) return { text: full, total: full.length, truncated: false }
	let end = limit
	const lineEnd = full.lastIndexOf('\n', limit)
	// 換行太前面（例如很長的一行字串）時照字元數切，不要只剩一點點。
	if (lineEnd > limit / 2) end = lineEnd
	const code = full.charCodeAt(end - 1)
	if (code >= 0xD800 && code <= 0xDBFF) end -= 1
	return { text: full.slice(0, end), total: full.length, truncated: true }
}

/** 引用（`derivedBy`、`referencedBy`）裡的一筆：服務給的是每一個引用的位置，同一個節點可能出現不只一次。 */
export type ReferenceLike = Readonly<{ kind: string; id: string; path: string }>

/** 每個節點只列一次（照第一次出現的順序），帶它引用的次數。 */
export function referencingNodes<T extends ReferenceLike>(references: readonly T[]): readonly Readonly<{ kind: string; id: string; count: number }>[] {
	const nodes = new Map<string, { kind: string; id: string; count: number }>()
	for (const reference of references) {
		const found = nodes.get(reference.id)
		if (found) found.count += 1
		else nodes.set(reference.id, { kind: reference.kind, id: reference.id, count: 1 })
	}
	return [...nodes.values()]
}
