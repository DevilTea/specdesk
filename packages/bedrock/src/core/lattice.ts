// 格點和區間（D326 第 5 點、26 §8.1）：scale s 的格點是 10^-s 的整數倍。值換成整數單位（bigint，值 × 10^s）之後，
// 格點上的推理都是整數運算，不經過 JS number。
import { parseNumeric } from './decimal'

const TEN = 10n

/** 十進位字串（`number` 的文法）的精確值：`n / 10^scale`，scale 是去掉結尾零之後的小數位數。 */
function rational(value: string): { n: bigint, scale: number } {
	const parsed = parseNumeric({ type: 'number', value })
	return { n: BigInt(parsed.sign) * BigInt(parsed.digits), scale: parsed.scale }
}

/**
 * 十進位字串的正規形式（D369）：去掉小數部分結尾的零，全部是零時連小數點一起去掉，`-0` 寫成 `0`。和 decision 的 solver
 * 產生的見證是同一種寫法，例如 `"1.250"` 是 `"1.25"`、`"-0.0"` 是 `"0"`。
 */
export function canonicalDecimal(value: string): string {
	const { n, scale } = rational(value)
	return fromUnits(n, scale)
}

/** 值在 scale 的格點上時，回傳它的整數單位；不在格點上時回傳 undefined。 */
export function toUnits(value: string, scale: number): bigint | undefined {
	const { n, scale: own } = rational(value)
	return own > scale ? undefined : n * TEN ** BigInt(scale - own)
}

/** 值是否在 scale 的格點上。 */
export function onLattice(value: string, scale: number): boolean {
	return toUnits(value, scale) !== undefined
}

/** 不大於值的最大格點，用整數單位表示。 */
export function floorUnits(value: string, scale: number): bigint {
	const { n, scale: own } = rational(value)
	if (own <= scale)
		return n * TEN ** BigInt(scale - own)
	// own 是去掉結尾零之後的位數，所以 n 一定除不盡 10^(own - scale)；BigInt 的除法往 0 截斷，負數要再減 1。
	return n / TEN ** BigInt(own - scale) - (n < 0n ? 1n : 0n)
}

/** 不小於值的最小格點，用整數單位表示。 */
export function ceilUnits(value: string, scale: number): bigint {
	return -floorUnits(value.startsWith('-') ? value.slice(1) : `-${value}`, scale)
}

/** 整數單位寫回十進位字串，剛好 `scale` 位小數（例如 scale 2 的 105 是 `"1.05"`）。 */
export function fromUnits(units: bigint, scale: number): string {
	const negative = units < 0n
	const digits = (negative ? -units : units).toString()
		.padStart(scale + 1, '0')
	const whole = scale ? digits.slice(0, -scale) : digits
	return `${negative ? '-' : ''}${whole}${scale ? `.${digits.slice(-scale)}` : ''}`
}

/** 區間的一端；`inclusive` 是閉端。值是十進位字串。 */
export interface IntervalBound {
	readonly value: string
	readonly inclusive: boolean
}

/** 數線上的區間；沒有寫的一端是無界。 */
export interface Interval {
	readonly lower?: IntervalBound
	readonly upper?: IntervalBound
}

/** 區間落在格點上的部分：整數單位的閉區間 `[min, max]`，沒有界的一端省略；沒有任何格點時是 `empty`。 */
export type LatticeRange
	= | { readonly empty: true }
		| { readonly empty: false, readonly min?: bigint, readonly max?: bigint }

/** 區間在 scale 的格點上的範圍：開端排除端點，端點不在格點上時往區間內收到最近的格點。 */
export function latticeRange(interval: Interval, scale: number): LatticeRange {
	let min: bigint | undefined
	let max: bigint | undefined
	if (interval.lower) {
		min = ceilUnits(interval.lower.value, scale)
		if (!interval.lower.inclusive && toUnits(interval.lower.value, scale) === min)
			min++
	}
	if (interval.upper) {
		max = floorUnits(interval.upper.value, scale)
		if (!interval.upper.inclusive && toUnits(interval.upper.value, scale) === max)
			max--
	}
	if (min !== undefined && max !== undefined && min > max)
		return { empty: true }
	return { empty: false, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) }
}

/** 精確比較兩個十進位字串。 */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
	const x = rational(a)
	const y = rational(b)
	const scale = Math.max(x.scale, y.scale)
	const left = x.n * TEN ** BigInt(scale - x.scale)
	const right = y.n * TEN ** BigInt(scale - y.scale)
	return left < right ? -1 : left > right ? 1 : 0
}

/** 值是否在區間裡（精確比較，不看格點）。 */
export function intervalContains(interval: Interval, value: string): boolean {
	const { lower, upper } = interval
	if (lower) {
		const order = compareDecimal(value, lower.value)
		if (order < 0 || (order === 0 && !lower.inclusive))
			return false
	}
	if (upper) {
		const order = compareDecimal(value, upper.value)
		if (order > 0 || (order === 0 && !upper.inclusive))
			return false
	}
	return true
}

function tighter(a: IntervalBound | undefined, b: IntervalBound | undefined, direction: 1 | -1): IntervalBound | undefined {
	if (!a || !b)
		return a ?? b
	const order = compareDecimal(a.value, b.value) * direction
	return order > 0 ? a : order < 0 ? b : { value: a.value, inclusive: a.inclusive && b.inclusive }
}

/** 兩個區間的交集（可能是空的，用 `latticeRange` 或 `intervalContains` 判斷）。 */
export function intersectIntervals(a: Interval, b: Interval): Interval {
	const lower = tighter(a.lower, b.lower, 1)
	const upper = tighter(a.upper, b.upper, -1)
	return { ...(lower ? { lower } : {}), ...(upper ? { upper } : {}) }
}
