/**
 * Rule 的排序鍵 `rank`（F-01；11 §2「`rank`」〔推得：D321、D57〕，F-00 設計提案 §1.5）。
 *
 * - `rank` 只在同一個 `parent` 底下比較；同值時依 ID 排序（UUIDv7 依建立時間遞增）。{@link compareRules} 是唯一的排序規則，讀取、
 *   大綱、Gherkin 匯出和批次寫入算位置都用它。
 * - `rank` 和 ID 一樣由工具配發，呼叫端不寫：建立和搬移時只說位置（最前、最後、某條 Rule 之前或之後），工具用 {@link rankBetween}
 *   算出夾在鄰居之間的鍵。兩個變更集在同一個位置各插一條 Rule，各自只寫新 Rule 的檔案，同步時不衝突，同值就依 ID 決定先後。
 * - 鍵的寫法是實作細節（11 §2、D54），用 rocicorp fractional-indexing 的格式：字元是 `0-9A-Za-z`，依 code unit 比較（數字 < 大寫 <
 *   小寫），長度 1–{@link MAX_RANK_LENGTH}。鍵是「整數部分＋小數部分」：第一個字元決定整數部分的長度（`a`–`z` 是 2–27 個字元，
 *   `A`–`Z` 是 27–2 個字元，往前插用），小數部分不能以 `0` 結尾。一直加在最後（或最前）只遞增（遞減）整數部分（`a0`、`a1`…`az`、
 *   `b00`…），鍵的長度依數量的對數增加；在兩個鍵中間插入才用小數部分。任兩個不同的鍵之間一定插得進另一個鍵。
 * - 鄰居同值（並行插入之後）或算出來的鍵超過長度上限時，{@link rankBetween} 回傳 `undefined`，呼叫端在同一個交易裡重新配發：同值時只
 *   重新配發那一段同值的 Rule（{@link ranksBetween}），超過上限時整個 `parent` 重新配發（{@link evenRanks}）。這只改 `rank`，不算修改
 *   （D254、D321）。
 */

export const RANK_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
export const MAX_RANK_LENGTH = 128
const RANK_PATTERN = new RegExp(`^[0-9A-Za-z]{1,${MAX_RANK_LENGTH}}$`, 'u')
const ZERO = RANK_DIGITS[0]!
const LAST = RANK_DIGITS.at(-1)!
/** 最小的整數部分（`A` 加 26 個 `0`）：它前面沒有整數，只能往小數部分插。 */
const SMALLEST_INTEGER = `A${ZERO.repeat(26)}`

/** 鍵不合法（格式或順序）：只在這個模組裡用，對外一律回傳 `undefined`。 */
class RankError extends Error {}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** 整數部分的長度，由第一個字元決定。 */
function integerLength(head: string): number {
	if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2
	if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2
	throw new RankError(`invalid head ${head}`)
}

function integerPart(key: string): string {
	const length = integerLength(key[0] ?? '')
	if (length > key.length) throw new RankError(`integer part of ${key} is too short`)
	return key.slice(0, length)
}

function validate(key: string): void {
	if (!RANK_PATTERN.test(key) || key === SMALLEST_INTEGER) throw new RankError(`invalid key ${key}`)
	const fraction = key.slice(integerPart(key).length)
	if (fraction.endsWith(ZERO)) throw new RankError(`fraction of ${key} ends in 0`)
}

/** `rank` 的格式是否合法（寫入時檢查，`schema.ts`）。 */
export function isRank(value: unknown): value is string {
	if (typeof value !== 'string') return false
	try {
		validate(value)
		return true
	}
	catch (error) {
		if (error instanceof RankError) return false
		throw error
	}
}

/** Rule 的順序：`rank` 再依 ID（11 §2）。`rank` 不合法（繞過服務的檔案）時排在最後，再依 ID。 */
export function compareRules(a: Readonly<{ id: string; rank: unknown }>, b: Readonly<{ id: string; rank: unknown }>): number {
	const left = isRank(a.rank) ? a.rank : undefined
	const right = isRank(b.rank) ? b.rank : undefined
	if (left !== undefined && right !== undefined) return compareCodeUnits(left, right) || compareCodeUnits(a.id, b.id)
	if (left !== right) return left === undefined ? 1 : -1
	return compareCodeUnits(a.id, b.id)
}

/**
 * Feature 在同一組裡的順序（11 §6「章」〔共識：D460〕）：`rank` 再依 ID。沒有 `rank` 的 Feature（D460 之前寫的，`rank` 不合法的也算）
 * 照 ID 排在最前面（owner 2026-12-19，D477），新放進來的 Feature 才不用改寫它們的檔案。
 * 暫時的相容：`specdesk-spec` 的 Feature 都補上 `rank` 之後移除（docs/plan/spec-migration-record.md §4.8 的相容清單）。
 */
export function compareFeatureRanks(a: Readonly<{ id: string; rank: unknown }>, b: Readonly<{ id: string; rank: unknown }>): number {
	const left = isRank(a.rank) ? a.rank : undefined
	const right = isRank(b.rank) ? b.rank : undefined
	if (left !== undefined && right !== undefined) return compareCodeUnits(left, right) || compareCodeUnits(a.id, b.id)
	if (left !== right) return left === undefined ? -1 : 1
	return compareCodeUnits(a.id, b.id)
}

/** 兩個小數部分之間的小數部分（`after` 是 undefined 時代表 1）。前提是 `before < after`、都沒有結尾的 `0`。 */
function midpoint(before: string, after: string | undefined): string {
	if (after !== undefined) {
		let common = 0
		while ((before[common] ?? ZERO) === after[common]) common += 1
		if (common > 0) return after.slice(0, common) + midpoint(before.slice(common), after.slice(common))
	}
	const low = before === '' ? 0 : RANK_DIGITS.indexOf(before[0]!)
	const high = after === undefined ? RANK_DIGITS.length : RANK_DIGITS.indexOf(after[0]!)
	if (high - low > 1) return RANK_DIGITS[Math.round((low + high) / 2)]!
	if (after !== undefined && after.length > 1) return after.slice(0, 1)
	return RANK_DIGITS[low]! + midpoint(before.slice(1), undefined)
}

/** 整數部分加一；整數用完（`z` 開頭的最大值）時是 undefined。 */
function increment(integer: string): string | undefined {
	const head = integer[0]!
	const digits = [...integer.slice(1)]
	for (let index = digits.length - 1; index >= 0; index -= 1) {
		const next = RANK_DIGITS.indexOf(digits[index]!) + 1
		if (next < RANK_DIGITS.length) {
			digits[index] = RANK_DIGITS[next]!
			return head + digits.join('')
		}
		digits[index] = ZERO
	}
	if (head === 'Z') return `a${ZERO}`
	if (head === 'z') return undefined
	const nextHead = String.fromCharCode(head.charCodeAt(0) + 1)
	if (nextHead > 'a') digits.push(ZERO)
	else digits.pop()
	return nextHead + digits.join('')
}

/** 整數部分減一；整數用完（`A` 開頭的最小值）時是 undefined。 */
function decrement(integer: string): string | undefined {
	const head = integer[0]!
	const digits = [...integer.slice(1)]
	for (let index = digits.length - 1; index >= 0; index -= 1) {
		const next = RANK_DIGITS.indexOf(digits[index]!) - 1
		if (next >= 0) {
			digits[index] = RANK_DIGITS[next]!
			return head + digits.join('')
		}
		digits[index] = LAST
	}
	if (head === 'a') return `Z${LAST}`
	if (head === 'A') return undefined
	const nextHead = String.fromCharCode(head.charCodeAt(0) - 1)
	if (nextHead < 'Z') digits.push(LAST)
	else digits.pop()
	return nextHead + digits.join('')
}

/** rocicorp fractional-indexing 的 `generateKeyBetween`；鍵不合法或順序不對時丟出 {@link RankError}。 */
function keyBetween(before: string | undefined, after: string | undefined): string {
	if (before !== undefined) validate(before)
	if (after !== undefined) validate(after)
	if (before !== undefined && after !== undefined && compareCodeUnits(before, after) >= 0) throw new RankError('out of order')
	if (before === undefined) {
		if (after === undefined) return `a${ZERO}`
		const integer = integerPart(after)
		if (integer === SMALLEST_INTEGER) return integer + midpoint('', after.slice(integer.length))
		if (integer < after) return integer
		const previous = decrement(integer)
		if (previous === undefined) throw new RankError('no smaller integer')
		return previous
	}
	const integer = integerPart(before)
	const fraction = before.slice(integer.length)
	if (after === undefined) return increment(integer) ?? integer + midpoint(fraction, undefined)
	const afterInteger = integerPart(after)
	if (integer === afterInteger) return integer + midpoint(fraction, after.slice(afterInteger.length))
	const next = increment(integer)
	if (next === undefined) throw new RankError('no larger integer')
	return next < after ? next : integer + midpoint(fraction, undefined)
}

/** rocicorp fractional-indexing 的 `generateNKeysBetween`：`count` 個遞增、夾在兩個鍵之間的鍵（盡量平均）。 */
function keysBetween(before: string | undefined, after: string | undefined, count: number): string[] {
	if (count === 0) return []
	if (count === 1) return [keyBetween(before, after)]
	if (after === undefined) {
		const result = [keyBetween(before, after)]
		while (result.length < count) result.push(keyBetween(result.at(-1), after))
		return result
	}
	if (before === undefined) {
		const result = [keyBetween(before, after)]
		while (result.length < count) result.push(keyBetween(before, result.at(-1)))
		return result.reverse()
	}
	const half = Math.floor(count / 2)
	const middle = keyBetween(before, after)
	return [...keysBetween(before, middle, half), middle, ...keysBetween(middle, after, count - half - 1)]
}

function capped(run: () => string[]): string[] | undefined {
	try {
		const keys = run()
		// 算出來的鍵超過長度上限，或是不合法（例如剛好是最小的整數 `A000…0`）時，交給呼叫端重新配發。
		return keys.every(key => key.length <= MAX_RANK_LENGTH && isRank(key)) ? keys : undefined
	}
	catch (error) {
		if (error instanceof RankError) return undefined
		throw error
	}
}

/**
 * 夾在 `before` 和 `after` 之間的鍵（沒有鄰居時給 undefined）。鄰居同值或順序不對、鍵不合法，或結果超過 {@link MAX_RANK_LENGTH}
 * 時回傳 undefined，呼叫端重新配發。
 */
export function rankBetween(before: string | undefined, after: string | undefined): string | undefined {
	return capped(() => [keyBetween(before, after)])?.[0]
}

/** `count` 個遞增、夾在 `before` 和 `after` 之間的鍵（重新配發一段同值的 Rule 用）；做不到時是 undefined。 */
export function ranksBetween(before: string | undefined, after: string | undefined, count: number): readonly string[] | undefined {
	return capped(() => keysBetween(before, after, count))
}

/** `count` 個遞增的鍵（整個 `parent` 重新配發用）：`a0`、`a1`…，都很短。 */
export function evenRanks(count: number): readonly string[] {
	return keysBetween(undefined, undefined, count)
}
