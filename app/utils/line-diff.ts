/**
 * 兩段文字逐行比較（最長共同子序列）：給變更集頁面顯示「目標分支 → 這個變更集」的 Workspace 內容差異（D182：核准的是審閱的人看到的
 * 版本）。只比較行，不做字元層級的比較。表格是行數相乘的大小：任何一邊超過 `limit` 行、或兩邊相乘超過 `cells` 時不算，回傳
 * undefined，呼叫端改成並排顯示。
 */
/** `folded`：{@link foldUnchanged} 收起的一段沒變的行（`text` 是給人看的說明）。 */
export type DiffLine = Readonly<{ kind: 'same' | 'added' | 'removed'; text: string; folded?: number }>

export function lineDiff(before: string, after: string, limit = 2_000, cells = 400_000): readonly DiffLine[] | undefined {
	const left = before === '' ? [] : before.split('\n')
	const right = after === '' ? [] : after.split('\n')
	if (left.length > limit || right.length > limit || left.length * right.length > cells) return undefined
	// lengths[i][j]：left[i..] 和 right[j..] 的最長共同子序列長度。
	const lengths: number[][] = Array.from({ length: left.length + 1 }, () => Array.from({ length: right.length + 1 }, () => 0))
	for (let i = left.length - 1; i >= 0; i--) {
		for (let j = right.length - 1; j >= 0; j--)
			lengths[i]![j] = left[i] === right[j] ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!)
	}
	const lines: DiffLine[] = []
	let i = 0
	let j = 0
	while (i < left.length && j < right.length) {
		if (left[i] === right[j]) {
			lines.push({ kind: 'same', text: left[i]! })
			i++
			j++
		}
		else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) { lines.push({ kind: 'removed', text: left[i]! }); i++ }
		else { lines.push({ kind: 'added', text: right[j]! }); j++ }
	}
	for (; i < left.length; i++) lines.push({ kind: 'removed', text: left[i]! })
	for (; j < right.length; j++) lines.push({ kind: 'added', text: right[j]! })
	return lines
}

/**
 * 只留下改了的行和它們前後各 `context` 行，其他連續沒變的行收成一行（`folded` 是收起的行數，`text` 由 `label` 寫）。
 * 收起的行數少於 2 時照原樣留著，不值得收。整段都沒變時回傳空陣列。
 */
export function foldUnchanged(lines: readonly DiffLine[], context: number, label: (count: number) => string): readonly DiffLine[] {
	const keep = lines.map(() => false)
	lines.forEach((line, index) => {
		if (line.kind === 'same') return
		for (let near = Math.max(0, index - context); near <= Math.min(lines.length - 1, index + context); near++) keep[near] = true
	})
	if (!keep.includes(true)) return []
	const folded: DiffLine[] = []
	for (let index = 0; index < lines.length;) {
		if (keep[index]) { folded.push(lines[index]!); index++; continue }
		let end = index
		while (end < lines.length && !keep[end]) end++
		const count = end - index
		if (count < 2) folded.push(...lines.slice(index, end))
		else folded.push({ kind: 'same', text: label(count), folded: count })
		index = end
	}
	return folded
}

/** 物件的 JSON，鍵照字母排序：同樣的設定一定得到同樣的文字，差異只有真的改了的部分。 */
export function stableJson(value: unknown): string {
	return JSON.stringify(sortKeys(value), null, 2)
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys)
	if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys((value as Record<string, unknown>)[key])]))
	return value
}

export type TextSegment = Readonly<{ text: string; invisible: boolean }>

/**
 * 把看不見的格式字元（Unicode 的 Cf：bidi 控制字元 U+202A–U+202E、U+2066–U+2069、零寬字元 U+200B–U+200F 等）換成看得見的
 * 記號，例如 `<U+202E>`：差異裡藏著這種字元時，審閱的人看得到，畫面的方向也不會被它改掉。另外也標出不是 Cf、但顯示成空白的
 * 填充字元（U+115F、U+1160、U+3164、U+FFA0 韓文填充字元，U+2800 點字空白）。
 */
const BLANK_FILLERS = new Set([0x115F, 0x1160, 0x3164, 0xFFA0, 0x2800])
export function visibleSegments(text: string): readonly TextSegment[] {
	const segments: TextSegment[] = []
	let plain = ''
	for (const char of text) {
		if (/\p{Cf}/u.test(char) || BLANK_FILLERS.has(char.codePointAt(0)!)) {
			if (plain) segments.push({ text: plain, invisible: false })
			plain = ''
			segments.push({ text: `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`, invisible: true })
		}
		else plain += char
	}
	if (plain) segments.push({ text: plain, invisible: false })
	return segments
}
