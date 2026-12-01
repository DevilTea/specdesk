/**
 * 兩段文字逐行比較（最長共同子序列）：給變更集頁面顯示「目標分支 → 這個變更集」的 Workspace 內容差異（D182：核准的是審閱的人看到的
 * 版本）。只比較行，不做字元層級的比較；任何一邊超過 `limit` 行時不算，回傳 undefined，呼叫端改成並排顯示。
 */
export type DiffLine = Readonly<{ kind: 'same' | 'added' | 'removed'; text: string }>

export function lineDiff(before: string, after: string, limit = 2_000): readonly DiffLine[] | undefined {
	const left = before === '' ? [] : before.split('\n')
	const right = after === '' ? [] : after.split('\n')
	if (left.length > limit || right.length > limit) return undefined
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

/** 物件的 JSON，鍵照字母排序：同樣的設定一定得到同樣的文字，差異只有真的改了的部分。 */
export function stableJson(value: unknown): string {
	return JSON.stringify(sortKeys(value), null, 2)
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys)
	if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys((value as Record<string, unknown>)[key])]))
	return value
}
