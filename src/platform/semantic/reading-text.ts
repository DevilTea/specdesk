import type { JsonValue } from '../../domain/validation'
import type { SemanticSource } from './nodes'
import { readSemanticNodeById } from './reads'

/**
 * 閱讀模式的文字（11 §6「節點檢視的分層和兩種模式」〔共識：D435 (6)〕）：statement、定義和步驟寫成一段一段，名詞的引用標出名詞的 ID，
 * 畫面滑過或點一下顯示它的定義和型別（{@link NounHint}）。
 *
 * - `{ text }`：文字（引用了不是名詞的目標時是目標的顯示文字）。
 * - `{ text, noun }`：名詞的引用，`text` 是名詞的 title。已刪除或不存在的名詞只是文字。
 * - `{ text, value }`：步驟裡值的佔位。`value` 是欄的名稱，`text` 是填進去的值；還沒填（`text` 是空字串）時畫面顯示欄名的小標籤。填進去的值
 *   是 boolean 時另帶 `flag`，畫面寫成「是／否」；沒給（D498 (1)）時 `flag` 是 null，畫面寫成「沒有值」。
 *
 * 只讀、不改任何東西。
 */
export type ReadingSegment = Readonly<{ text: string; noun?: string; value?: string; flag?: boolean | null }>

/** 名詞滑過時顯示的內容：title、`key`、定義的顯示字串和型別（key 檢視的 `data.type`）；型別由另一個名詞放寬而來時，`source` 是那個名詞的 title；識別值的集合（補格式組 2d）的 `listKey` 是它指到的清單的 `key`。 */
export type NounHint = Readonly<{ title: string; key?: string; definition: string; type?: JsonValue; source?: string; listKey?: string }>

type Shown = Readonly<Record<string, unknown>>

/**
 * 讀取輸出的片段陣列（引用片段帶 `kind`、`display`、`status`，`fragment-display.ts`）換成 {@link ReadingSegment}。相鄰的文字併成一段。
 * `fill` 給一個欄的值（填好的步驟）；沒有給、或給 `undefined` 時那段是空的欄名小標籤。`columnName` 把片段裡的欄（ID 或名稱）換成名稱。
 * `flag` 給值是 boolean 的欄的值。
 */
export function readingSegments(fragments: unknown, fill?: (column: string) => string | undefined, columnName: (column: string) => string = column => column, flag?: (column: string) => boolean | null | undefined): readonly ReadingSegment[] {
	if (!Array.isArray(fragments)) return []
	const segments: ReadingSegment[] = []
	const push = (segment: ReadingSegment) => {
		const last = segments.at(-1)
		if (last && segment.noun === undefined && segment.value === undefined && last.noun === undefined && last.value === undefined) segments[segments.length - 1] = { text: last.text + segment.text }
		else if (segment.text !== '' || segment.value !== undefined) segments.push(segment)
	}
	for (const fragment of fragments as readonly unknown[]) {
		if (typeof fragment !== 'object' || fragment === null || Array.isArray(fragment)) continue
		const item = fragment as Shown
		if (typeof item.text === 'string') push({ text: item.text })
		else if (typeof item.ref === 'string') {
			const display = typeof item.display === 'string' ? item.display : item.ref
			push(item.kind === 'noun' && item.status === undefined ? { text: display, noun: item.ref } : { text: display })
		}
		else if (typeof item.value === 'string') {
			const text = fill?.(item.value) ?? ''
			const bool = text === '' ? undefined : flag?.(item.value)
			push({ text, value: columnName(item.value), ...(bool === undefined ? {} : { flag: bool }) })
		}
		else if (typeof item.number === 'string') push({ text: item.number })
		else if (typeof item.plain === 'string') push({ text: item.plain })
	}
	return segments
}

/** 這些段落裡引用到的名詞（依出現的順序，不重複）。 */
export function segmentNouns(lists: readonly (readonly ReadingSegment[])[]): readonly string[] {
	return [...new Set(lists.flatMap(list => list.flatMap(segment => segment.noun === undefined ? [] : [segment.noun])))]
}

/** 名詞的 {@link NounHint}（以 ID 為 key）；讀不到或已刪除的名詞不列。 */
export async function nounHints(source: SemanticSource, ids: readonly string[]): Promise<Readonly<Record<string, NounHint>>> {
	const hints: Record<string, NounHint> = {}
	for (const id of ids) {
		const view = (await readSemanticNodeById(source, id)).view
		if (!view || view.node.kind !== 'noun' || view.node.deleted) continue
		const data = view.node.data
		const title = typeof data.title === 'string' && data.title !== '' ? data.title : id
		const strict = typeof data.type === 'object' && data.type !== null && !Array.isArray(data.type) ? data.type.noun : undefined
		const from = typeof strict === 'string' ? (await readSemanticNodeById(source, strict)).view?.node.data.title : undefined
		const of = typeof data.type === 'object' && data.type !== null && !Array.isArray(data.type) ? data.type.of : undefined
		const list = typeof of === 'object' && of !== null && !Array.isArray(of) && typeof of.list === 'string' ? (await readSemanticNodeById(source, of.list)).view?.node.data.key : undefined
		hints[id] = { title, ...(typeof data.key === 'string' ? { key: data.key } : {}), definition: view.node.definitionText ?? '', ...(data.type === undefined ? {} : { type: data.type }), ...(typeof from === 'string' ? { source: from } : {}), ...(typeof list === 'string' ? { listKey: list } : {}) }
	}
	return hints
}

const VALUE_OPEN = '{{value:'

/**
 * Scenario 一步的 {@link ReadingSegment}：`fragments` 是讀取輸出的步驟片段（值的佔位存欄 ID），`shown` 是那一步的顯示字串（`stepsText`，佔位寫
 * `{{value:<欄的名稱>}}`），欄的名稱從顯示字串對齊取出。`values` 是第一列例子的值（以欄 ID 為 key）；沒有給時佔位是欄名的小標籤。`flags` 是
 * 值是 boolean 的欄。
 */
export function stepSegments(fragments: unknown, shown: string, values?: Readonly<Record<string, string>>, flags?: Readonly<Record<string, boolean | null>>): readonly ReadingSegment[] {
	const names = new Map<string, string>()
	let position = 0
	for (const fragment of Array.isArray(fragments) ? fragments as readonly unknown[] : []) {
		if (typeof fragment !== 'object' || fragment === null || Array.isArray(fragment)) continue
		const item = fragment as Shown
		if (typeof item.value === 'string') {
			if (!shown.startsWith(VALUE_OPEN, position)) break
			const end = shown.indexOf('}}', position + VALUE_OPEN.length)
			if (end < 0) break
			names.set(item.value, shown.slice(position + VALUE_OPEN.length, end))
			position = end + 2
			continue
		}
		const text = typeof item.text === 'string' ? item.text : typeof item.ref === 'string' ? (typeof item.display === 'string' ? item.display : item.ref) : typeof item.number === 'string' ? item.number : typeof item.plain === 'string' ? item.plain : ''
		position += text.length
	}
	return readingSegments(fragments, values ? column => values[column] : undefined, column => names.get(column) ?? column, flags ? column => flags[column] : undefined)
}
