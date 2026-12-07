import type { ExpressionRoundingMode } from './types'
import { parseNumeric } from '../core/decimal'

/** 精確十進位：值是 `n / 10^scale`，n 是 bigint。不經過 JS number。 */
export interface Exact {
	readonly n: bigint
	readonly scale: number
}

export class DivisionByZero extends Error {}

const TEN = 10n
function power(exponent: number): bigint {
	return TEN ** BigInt(exponent)
}

/** 十進位字串（`integer` 或 `number` 的文法，見 `core/decimal.ts`）轉成精確值；文法錯誤丟 TypeError。 */
export function exact(value: string, integer = false): Exact {
	const parsed = parseNumeric({ type: integer ? 'integer' : 'number', value })
	return { n: BigInt(parsed.sign) * BigInt(parsed.digits), scale: parsed.scale }
}

/** 寫出來的小數位數（`"0.50"` 是 2），型別檢查用；和 `exact` 正規化後的 scale 不同。 */
export function writtenScale(value: string): number {
	const point = value.indexOf('.')
	return point < 0 ? 0 : value.length - point - 1
}

function align(a: Exact, b: Exact): [bigint, bigint, number] {
	const scale = Math.max(a.scale, b.scale)
	return [a.n * power(scale - a.scale), b.n * power(scale - b.scale), scale]
}

export function add(a: Exact, b: Exact): Exact {
	const [x, y, scale] = align(a, b)
	return { n: x + y, scale }
}

export function subtract(a: Exact, b: Exact): Exact {
	const [x, y, scale] = align(a, b)
	return { n: x - y, scale }
}

export function multiply(a: Exact, b: Exact): Exact {
	return { n: a.n * b.n, scale: a.scale + b.scale }
}

export function compare(a: Exact, b: Exact): -1 | 0 | 1 {
	const [x, y] = align(a, b)
	return x < y ? -1 : x > y ? 1 : 0
}

/** 整數除法加上捨入；den 不是 0。 */
function divideRounded(num: bigint, den: bigint, mode: ExpressionRoundingMode): bigint {
	const quotient = num / den
	const remainder = num % den
	if (remainder === 0n)
		return quotient
	const positive = (num < 0n) === (den < 0n)
	const away = positive ? quotient + 1n : quotient - 1n
	const twice = (remainder < 0n ? -remainder : remainder) * 2n
	const half = den < 0n ? -den : den
	const order = twice < half ? -1 : twice > half ? 1 : 0
	switch (mode) {
		case 'down':
			return quotient
		case 'up':
			return away
		case 'floor':
			return positive ? quotient : away
		case 'ceiling':
			return positive ? away : quotient
		case 'half-up':
			return order >= 0 ? away : quotient
		case 'half-even':
			return order > 0 || (order === 0 && quotient % 2n !== 0n) ? away : quotient
	}
}

/** 換成指定的小數位數；位數變少時照 mode 捨入。 */
export function rescale(a: Exact, scale: number, mode: ExpressionRoundingMode): Exact {
	if (scale >= a.scale)
		return { n: a.n * power(scale - a.scale), scale }
	return { n: divideRounded(a.n, power(a.scale - scale), mode), scale }
}

/** a / b，結果有 `scale` 位小數，照 mode 捨入。 */
export function divide(a: Exact, b: Exact, scale: number, mode: ExpressionRoundingMode): Exact {
	if (b.n === 0n)
		throw new DivisionByZero('Division by zero')
	const exponent = scale + b.scale - a.scale
	const num = exponent >= 0 ? a.n * power(exponent) : a.n
	const den = exponent >= 0 ? b.n : b.n * power(-exponent)
	return { n: divideRounded(num, den, mode), scale }
}

/** 寫成剛好 `scale` 位小數的十進位字串；a 的位數不能多於 scale。 */
export function format(a: Exact, scale: number): string {
	if (a.scale > scale)
		throw new RangeError('Value has more fraction digits than the target scale')
	const n = a.n * power(scale - a.scale)
	const negative = n < 0n
	const digits = (negative ? -n : n).toString()
		.padStart(scale + 1, '0')
	const whole = scale ? digits.slice(0, -scale) : digits
	const fraction = scale ? `.${digits.slice(-scale)}` : ''
	return `${negative ? '-' : ''}${whole}${fraction}`
}
