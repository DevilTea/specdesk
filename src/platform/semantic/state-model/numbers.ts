import { canonicalExpressionDecimal, parseExpressionDuration, parseExpressionInstant } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import { isDecimalString, latticeScale } from '../decision-table'
import type { StoredFieldType, StoredNounType } from '../noun-type'

/**
 * 數字的準確算術，和把加減的式子拆成「係數 × 值」（17 §5.1 的候選值、「型別已經決定真假」、一次最多加減多少）。
 *
 * integer、decimal、money 用它的數，duration、instant 用秒數；同一個比較的兩邊一定是同一種，加起來不會混到。
 */
export type Rational = Readonly<{ top: bigint; bottom: bigint }>

export const ZERO: Rational = { top: 0n, bottom: 1n }
const gcd = (left: bigint, right: bigint): bigint => right === 0n ? left : gcd(right, left % right)
function rational(top: bigint, bottom: bigint): Rational {
	const sign = bottom < 0n ? -1n : 1n
	const shared = gcd(top < 0n ? -top : top, bottom * sign) || 1n
	return { top: sign * top / shared, bottom: sign * bottom / shared }
}
export const whole = (value: bigint | number): Rational => ({ top: BigInt(value), bottom: 1n })
export const plus = (left: Rational, right: Rational): Rational => rational(left.top * right.bottom + right.top * left.bottom, left.bottom * right.bottom)
export const times = (left: Rational, right: Rational): Rational => rational(left.top * right.top, left.bottom * right.bottom)
export const minus = (value: Rational): Rational => ({ top: -value.top, bottom: value.bottom })
export const over = (left: Rational, right: Rational): Rational => rational(left.top * right.bottom, left.bottom * right.top)
export const order = (left: Rational, right: Rational): number => {
	const found = left.top * right.bottom - right.top * left.bottom
	return found < 0n ? -1 : found > 0n ? 1 : 0
}
export const largest = (values: readonly Rational[]): Rational | undefined => values.reduce<Rational | undefined>((most, value) => most === undefined || order(value, most) > 0 ? value : most, undefined)
export const smallest = (values: readonly Rational[]): Rational | undefined => values.reduce<Rational | undefined>((least, value) => least === undefined || order(value, least) < 0 ? value : least, undefined)

/** 進位到小數 `scale` 位可能是哪些：剛好在格點上的是它自己，不然是上下兩個。 */
export function roundings(value: Rational, scale: number): readonly Rational[] {
	const unit = 10n ** BigInt(scale)
	const top = value.top * unit
	const down = top / value.bottom - (top % value.bottom !== 0n && top < 0n ? 1n : 0n)
	return [down, ...top % value.bottom === 0n ? [] : [down + 1n]].map(item => rational(item, unit))
}

/** 整數的寫法；不是整數時是 undefined。 */
export const wholeText = ({ top, bottom }: Rational): string | undefined => top % bottom === 0n ? String(top / bottom) : undefined

function decimal(text: string): Rational {
	const [left = '0', right = ''] = text.split('.')
	return rational(BigInt(`${left}${right}`), 10n ** BigInt(right.length))
}

type AnyType = StoredFieldType | StoredNounType
export type NumericType = Extract<AnyType, { type: 'integer' | 'decimal' | 'money' | 'duration' | 'instant' }>
export const isNumeric = (type: AnyType | undefined): type is NumericType => type !== undefined && ['integer', 'decimal', 'money', 'duration', 'instant'].includes(type.type)

/** 一個輸入的寫法的值是多少；不是數字、期間或時間點時是 undefined。 */
export function numberOf(value: unknown): Rational | undefined {
	if (typeof value !== 'string') return undefined
	const text = isDecimalString(value) ? value : parseExpressionInstant(value) ?? parseExpressionDuration(value)
	return text === undefined ? undefined : decimal(String(text))
}

/** 換回輸入的寫法；不在格點上、或寫不出來時是 undefined。 */
export function writeNumber(type: NumericType, value: Rational): string | undefined {
	const scale = BigInt(type.type === 'instant' ? 0 : type.type === 'duration' ? type.scale ?? 0 : latticeScale(type))
	const scaled = value.top * 10n ** scale
	if (scaled % value.bottom !== 0n) return undefined
	const digits = scaled / value.bottom
	const sign = digits < 0n ? '-' : ''
	const text = String(digits < 0n ? -digits : digits).padStart(Number(scale) + 1, '0')
	const plain = canonicalExpressionDecimal(scale === 0n ? `${sign}${text}` : `${sign}${text.slice(0, -Number(scale))}.${text.slice(-Number(scale))}`)
	if (type.type === 'duration') return digits < 0n ? `-PT${plain.slice(1)}S` : `PT${plain}S`
	if (type.type !== 'instant') return plain
	const date = new Date(Number(digits) * 1000)
	return digits > -62_135_596_801n && digits < 253_402_300_800n ? date.toISOString().replace('.000Z', 'Z') : undefined
}

/** 格點上的一格。 */
export const stepOf = (type: NumericType): Rational => ({ top: 1n, bottom: 10n ** BigInt(type.type === 'instant' ? 0 : type.type === 'duration' ? type.scale ?? 0 : latticeScale(type)) })

/** 型別寫的上下限。 */
export const boundsOf = (type: NumericType): Readonly<{ min: Rational | undefined; max: Rational | undefined }> => ({ min: numberOf(type.min), max: numberOf(type.max) })

/** `常數 ＋ Σ 係數 × 值`；`terms` 的 key 是呼叫端給每一個讀到的值的名稱。 */
export type Linear = Readonly<{ constant: Rational; terms: ReadonlyMap<string, Rational> }>

const add = (left: Linear, right: Linear): Linear => {
	const terms = new Map(left.terms)
	for (const [key, value] of right.terms) {
		const sum = plus(terms.get(key) ?? ZERO, value)
		if (sum.top === 0n) terms.delete(key)
		else terms.set(key, sum)
	}
	return { constant: plus(left.constant, right.constant), terms }
}
const scaled = (value: Linear, by: Rational): Linear => ({ constant: times(value.constant, by), terms: by.top === 0n ? new Map() : new Map([...value.terms].map(([key, item]) => [key, times(item, by)])) })

/**
 * 拆不開的（兩個值相乘、除、進位、`if`）是 undefined。`leaf` 回答一個讀值的節點：再拆下去的式子、一個名稱，或 undefined（拆不開）。
 */
export function linearOf(value: unknown, leaf: (node: Readonly<Record<string, unknown>>) => Linear | string | undefined): Linear | undefined {
	if (!isRecord(value)) return undefined
	if (isRecord(value.literal)) {
		const constant = numberOf(value.literal.value)
		return constant && { constant, terms: new Map() }
	}
	const args = Array.isArray(value.args) ? value.args : []
	if ((value.op === 'add' || value.op === 'sub') && args.length === 2) {
		const [left, right] = args.map(item => linearOf(item, leaf))
		return left && right && add(left, value.op === 'add' ? right : scaled(right, whole(-1)))
	}
	if (value.op === 'mul' && args.length === 2 && value.scale === undefined) {
		const [left, right] = args.map(item => linearOf(item, leaf))
		if (!left || !right) return undefined
		return left.terms.size === 0 ? scaled(right, left.constant) : right.terms.size === 0 ? scaled(left, right.constant) : undefined
	}
	if (value.op !== undefined) return undefined
	const found = leaf(value)
	return typeof found === 'string' ? { constant: ZERO, terms: new Map([[found, whole(1)]]) } : found
}

/** 左邊減右邊。 */
export function difference(left: unknown, right: unknown, leaf: Parameters<typeof linearOf>[1]): Linear | undefined {
	const [first, second] = [linearOf(left, leaf), linearOf(right, leaf)]
	return first && second && less(first, second)
}
export const less = (left: Linear, right: Linear): Linear => add(left, scaled(right, whole(-1)))

/** 每個值各自在 `range` 裡任取時，總和最小和最大多少；沒有界線的是 undefined。 */
export function spanOf({ constant, terms }: Linear, range: (key: string) => Readonly<{ min: Rational | undefined; max: Rational | undefined }>): Readonly<{ min: Rational | undefined; max: Rational | undefined }> {
	let min: Rational | undefined = constant
	let max: Rational | undefined = constant
	for (const [key, by] of terms) {
		const own = range(key)
		const [low, high] = by.top < 0n ? [own.max, own.min] : [own.min, own.max]
		min = min && low && plus(min, times(low, by))
		max = max && high && plus(max, times(high, by))
	}
	return { min, max }
}
