/**
 * Rule 的排序鍵 `rank`（F-01；11 §2「`rank`」〔推得：D321、D57〕，F-00 設計提案 §1.5）。
 *
 * - `rank` 只在同一個 `parent` 底下比較；同值時依 ID 排序（UUIDv7 依建立時間遞增）。{@link compareRules} 是唯一的排序規則，讀取、
 *   大綱、Gherkin 匯出和批次寫入算位置都用它。
 * - `rank` 和 ID 一樣由工具配發，呼叫端不寫：建立和搬移時只說位置（最前、最後、某條 Rule 之前或之後），工具用 {@link rankBetween}
 *   算出夾在鄰居之間的鍵。兩個變更集在同一個位置各插一條 Rule，各自只寫新 Rule 的檔案，同步時不衝突，同值就依 ID 決定先後。
 * - 鍵的寫法是實作細節（D54），照設計提案 §1.5：字元是 `0-9A-Za-z`，依 code unit 比較（數字 < 大寫 < 小寫），長度 1–
 *   {@link MAX_RANK_LENGTH}，最後一個字元不能是 `0`。把鍵當成 62 進位的小數（`0.<鍵>`），最後一條讓任兩個不同的鍵之間一定插得進
 *   另一個鍵（分數索引的一般做法）。
 * - 鄰居同值（並行插入之後）或算出來的鍵超過長度上限時，{@link rankBetween} 回傳 `undefined`，呼叫端在同一個交易裡把那個 `parent`
 *   底下的 Rule 重新配發等距的鍵（{@link evenRanks}）。這只改 `rank`，不算修改（D254、D321）。
 */

export const RANK_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
export const MAX_RANK_LENGTH = 128
const RANK_PATTERN = new RegExp(`^[0-9A-Za-z]{1,${MAX_RANK_LENGTH}}$`, 'u')

/** `rank` 的格式是否合法（寫入時檢查，`schema.ts`）。 */
export function isRank(value: unknown): value is string {
	return typeof value === 'string' && RANK_PATTERN.test(value) && !value.endsWith('0')
}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** Rule 的順序：`rank` 再依 ID（11 §2）。`rank` 不合法（繞過服務的檔案）時排在最後，再依 ID。 */
export function compareRules(a: Readonly<{ id: string; rank: unknown }>, b: Readonly<{ id: string; rank: unknown }>): number {
	const left = isRank(a.rank) ? a.rank : undefined
	const right = isRank(b.rank) ? b.rank : undefined
	if (left !== undefined && right !== undefined) return compareCodeUnits(left, right) || compareCodeUnits(a.id, b.id)
	if (left !== right) return left === undefined ? 1 : -1
	return compareCodeUnits(a.id, b.id)
}

/** 兩個鍵之間的鍵（`after` 是 undefined 時代表 1）：rocicorp fractional-indexing 的 `midpoint`。前提是 `before < after`、都沒有結尾的 `0`。 */
function midpoint(before: string, after: string | undefined): string {
	if (after !== undefined) {
		let common = 0
		while ((before[common] ?? '0') === after[common]) common += 1
		if (common > 0) return after.slice(0, common) + midpoint(before.slice(common), after.slice(common))
	}
	const low = before === '' ? 0 : RANK_DIGITS.indexOf(before[0]!)
	const high = after === undefined ? RANK_DIGITS.length : RANK_DIGITS.indexOf(after[0]!)
	if (high - low > 1) return RANK_DIGITS[Math.round((low + high) / 2)]!
	if (after !== undefined && after.length > 1) return after.slice(0, 1)
	return RANK_DIGITS[low]! + midpoint(before.slice(1), undefined)
}

/**
 * 夾在 `before` 和 `after` 之間的鍵（沒有鄰居時給 undefined）。鄰居同值或順序不對、鍵不合法，或結果超過 {@link MAX_RANK_LENGTH}
 * 時回傳 undefined，呼叫端改用 {@link evenRanks} 重新配發。
 */
export function rankBetween(before: string | undefined, after: string | undefined): string | undefined {
	if ((before !== undefined && !isRank(before)) || (after !== undefined && !isRank(after))) return undefined
	if (before !== undefined && after !== undefined && compareCodeUnits(before, after) >= 0) return undefined
	const result = midpoint(before ?? '', after)
	return result.length <= MAX_RANK_LENGTH ? result : undefined
}

/** `count` 個等距、遞增的鍵（重新配發用）：最短的固定長度，去掉結尾的 `0`。 */
export function evenRanks(count: number): readonly string[] {
	const base = RANK_DIGITS.length
	let length = 1
	while (base ** length <= count) length += 1
	const span = BigInt(base) ** BigInt(length)
	const result: string[] = []
	for (let index = 1; index <= count; index += 1) {
		let value = span * BigInt(index) / BigInt(count + 1)
		let digits = ''
		for (let position = 0; position < length; position += 1) {
			digits = RANK_DIGITS[Number(value % BigInt(base))]! + digits
			value /= BigInt(base)
		}
		result.push(digits.replace(/0+$/u, ''))
	}
	return result
}
