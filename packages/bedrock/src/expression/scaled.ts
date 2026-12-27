// 編譯過的求值器（compiled.ts）的數值：每個運算式的小數位數編譯時就知道，所以值只記「幾個 10^-scale」。放得進安全整數的是 JS number，放不進的是 bigint；同一個值只有
// 一種寫法，所以同一個 scale 的兩個值可以直接用 `===`、`<` 比。每一步都是精確的整數運算：number 的結果超出安全整數時，整步改用 bigint 重算。語意和 arithmetic.ts 相同，
// 由 compiled-comparison.unit.test.ts 逐一比對。
import type { ExpressionRoundingMode } from './types'
import { fromUnits } from '../core/lattice'

/** 幾個 `10^-scale`；安全整數一定是 number，其他一定是 bigint。 */
export type Units = number | bigint

const MOST = Number.MAX_SAFE_INTEGER
const MOST_BIG = BigInt(MOST)

/** 放得進安全整數就換成 number。 */
export function unitsOf(value: bigint): Units {
	return value <= MOST_BIG && value >= -MOST_BIG ? Number(value) : value
}

function isSafe(value: number): boolean {
	return value <= MOST && value >= -MOST
}

/** `10^exponent`；超出安全整數的只有 bigint。 */
export interface Factor { readonly small: number | undefined, readonly big: bigint }
export function factorOf(exponent: number): Factor {
	const big = 10n ** BigInt(exponent)
	return { small: big <= MOST_BIG ? Number(big) : undefined, big }
}

export function addUnits(a: Units, b: Units): Units {
	if (typeof a === 'number' && typeof b === 'number') {
		const sum = a + b
		if (isSafe(sum))
			return sum
	}
	return unitsOf(BigInt(a) + BigInt(b))
}

export function subtractUnits(a: Units, b: Units): Units {
	if (typeof a === 'number' && typeof b === 'number') {
		const difference = a - b
		if (isSafe(difference))
			return difference
	}
	return unitsOf(BigInt(a) - BigInt(b))
}

export function multiplyUnits(a: Units, b: Units): Units {
	if (typeof a === 'number' && typeof b === 'number') {
		// 真正的積超出安全整數時，捨入過的積也超出。加 0 把 -0 換成 0。
		const product = a * b + 0
		if (isSafe(product))
			return product
	}
	return unitsOf(BigInt(a) * BigInt(b))
}

export function scaleUnits(a: Units, factor: Factor): Units {
	if (typeof a === 'number' && factor.small !== undefined) {
		const product = a * factor.small
		if (isSafe(product))
			return product
	}
	return unitsOf(BigInt(a) * factor.big)
}

/** 商往 0 取整之後，照 mode 要不要往遠離 0 的方向多一格。`twice` 是餘數的兩倍和除數比（大小，不看正負號），`odd` 是商是奇數。 */
function goesAway(mode: ExpressionRoundingMode, positive: boolean, twice: -1 | 0 | 1, odd: boolean): boolean {
	switch (mode) {
		case 'down':
			return false
		case 'up':
			return true
		case 'floor':
			return !positive
		case 'ceiling':
			return positive
		case 'half-up':
			return twice >= 0
		case 'half-even':
			return twice > 0 || (twice === 0 && odd)
	}
}

/** `num / den` 照 mode 捨入；`den` 不是 0。 */
export function divideUnits(num: Units, den: Units, mode: ExpressionRoundingMode): Units {
	if (typeof num === 'number' && typeof den === 'number') {
		// `%` 對 number 是精確的；減掉餘數之後除得盡，商也是精確的。
		const remainder = num % den
		const quotient = (num - remainder) / den + 0
		if (remainder === 0)
			return quotient
		const positive = (num < 0) === (den < 0)
		// 兩倍最多 2^54，乘 2 不會有誤差。
		const difference = Math.abs(remainder) * 2 - Math.abs(den)
		return goesAway(mode, positive, difference < 0 ? -1 : difference > 0 ? 1 : 0, quotient % 2 !== 0) ? quotient + (positive ? 1 : -1) : quotient
	}
	const [n, d] = [BigInt(num), BigInt(den)]
	const quotient = n / d
	const remainder = n % d
	if (remainder === 0n)
		return unitsOf(quotient)
	const positive = (n < 0n) === (d < 0n)
	const difference = (remainder < 0n ? -remainder : remainder) * 2n - (d < 0n ? -d : d)
	return unitsOf(goesAway(mode, positive, difference < 0n ? -1 : difference > 0n ? 1 : 0, quotient % 2n !== 0n) ? quotient + (positive ? 1n : -1n) : quotient)
}

/** 剛好 `scale` 位小數的十進位字串。 */
export function fixedText(value: Units, scale: number): string {
	return scale === 0 ? String(value) : fromUnits(BigInt(value), scale)
}

/** 正規的十進位字串：去掉小數結尾的零。 */
export function plainText(value: Units, scale: number): string {
	return scale === 0
		? String(value)
		: fixedText(value, scale)
				.replace(/\.?0+$/, '')
}
