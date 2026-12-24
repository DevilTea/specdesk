// 精確有理數（D345）：分子、分母都是 bigint，不經過 JS number。線性整數算術的判定程序用它算 simplex 的 pivot；
// 分母一律是正的，分子和分母互質，所以同一個值只有一種表示。

export interface Rational {
	readonly n: bigint
	readonly d: bigint
}

function gcd(a: bigint, b: bigint): bigint {
	let x = a < 0n ? -a : a
	let y = b < 0n ? -b : b
	while (y !== 0n)
		[x, y] = [y, x % y]
	return x
}

/** `n / d` 的正規表示；`d` 不能是 0。 */
export function rational(n: bigint, d: bigint = 1n): Rational {
	if (d === 0n)
		throw new RangeError('The denominator is zero')
	// 整數不用約分：證明裡絕大多數的值都是整數，每一步都算最大公因數會占掉大半的時間。
	if (d === 1n)
		return { n, d }
	const divisor = gcd(n, d) * (d < 0n ? -1n : 1n)
	return { n: n / divisor, d: d / divisor }
}

export const ZERO: Rational = rational(0n)

export function addRational(a: Rational, b: Rational): Rational {
	return rational(a.n * b.d + b.n * a.d, a.d * b.d)
}

export function subtractRational(a: Rational, b: Rational): Rational {
	return rational(a.n * b.d - b.n * a.d, a.d * b.d)
}

export function multiplyRational(a: Rational, b: Rational): Rational {
	return rational(a.n * b.n, a.d * b.d)
}

/** `a / b`；`b` 不能是 0。 */
export function divideRational(a: Rational, b: Rational): Rational {
	return rational(a.n * b.d, a.d * b.n)
}

export function compareRational(a: Rational, b: Rational): -1 | 0 | 1 {
	const left = a.n * b.d
	const right = b.n * a.d
	return left < right ? -1 : left > right ? 1 : 0
}

/** 整數除法往負無限大取整（BigInt 的 `/` 往 0 截斷）；`d` 是正的。 */
export function floorDivide(n: bigint, d: bigint): bigint {
	const quotient = n / d
	return n % d !== 0n && n < 0n ? quotient - 1n : quotient
}

/** 整數除法往正無限大取整；`d` 是正的。 */
export function ceilDivide(n: bigint, d: bigint): bigint {
	return -floorDivide(-n, d)
}

/** 不大於 `a` 的最大整數。 */
export function floorRational(a: Rational): bigint {
	return floorDivide(a.n, a.d)
}

export function isIntegerRational(a: Rational): boolean {
	return a.d === 1n
}

/** 幾個整數的最大公因數（不看正負號）；全部是 0 時是 0。 */
export function gcdOf(values: Iterable<bigint>): bigint {
	let result = 0n
	for (const value of values)
		result = gcd(result, value)
	return result
}
