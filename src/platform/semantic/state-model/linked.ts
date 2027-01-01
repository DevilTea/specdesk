import { minus, order, over, plus, times, whole, ZERO, type Rational } from './numbers'

/**
 * 條件裡互相差一個數的值，門檻要跟著換算過去（17 §5.1〔共識：D566〕）：`go(a, b)` 的條件是 `b = a + 500`，做 `x := a`，主張「`x < 4099`」時，`a` 要試 4099，`b` 就要試 4599。
 * 只給規格裡寫出來的數時，兩個要同時剛好的那一組試不到，操作在關鍵的地方看起來做不到。
 */

/** `常數 ＋ Σ 係數 × 值` 是 0 的時候會翻面的一個比較，或存進去的一個式子（存進去的那個地方也是一項）。同一個地方可以有兩項：存進去的是改之後的。 */
export type Relation = Readonly<{ constant: Rational; terms: readonly (readonly [key: string, by: Rational])[] }>
/** 每個地方要試的數；`cut` 是換算出來的太多、沒有全部留下來的地方。 */
export type Linked = Readonly<{ numbers: ReadonlyMap<string, readonly Rational[]>; cut: ReadonlySet<string> }>

/** 一個地方最多留幾個。 */
const MOST = 24
/** 一個比較讀到三個以上的值時，其他的最多搭配幾組。 */
const MOST_MIXES = 64

const size = (value: Rational): Rational => value.top < 0n ? minus(value) : value
const textOf = ({ top, bottom }: Rational): string => `${top}/${bottom}`

/**
 * 從 `seeds`（和不會變的數比的門檻、型別的上下限）開始，沿著 `relations` 一個一個換算。同一條路上每一個比較只用一次：繞回自己的會一直換算下去，而需要的那一組一定有一條不重複的路。
 * `step` 是那個地方的一格：係數不是 1 時，前後一格要各自換算，換算完再加減一格會跳過。
 */
export function linkedNumbers(relations: readonly Relation[], seeds: ReadonlyMap<string, readonly Rational[]>, step: (key: string) => Rational): Linked {
	const numbers = new Map<string, Map<string, Rational>>()
	const cut = new Set<string>()
	const queue: Readonly<{ key: string; value: Rational; used: ReadonlySet<number> }>[] = []
	const put = (key: string, value: Rational, used: ReadonlySet<number>): void => {
		const own = numbers.get(key) ?? new Map<string, Rational>()
		numbers.set(key, own)
		if (own.has(textOf(value))) return
		if (own.size >= MOST && used.size > 0) return void cut.add(key)
		own.set(textOf(value), value)
		queue.push({ key, value, used })
	}
	for (const [key, values] of seeds) for (const value of values) put(key, value, new Set())
	/** 沒有別的線索時當成多少：最接近零的那一個。 */
	const nominal = (key: string): Rational => [...seeds.get(key) ?? []].sort((left, right) => order(size(left), size(right)))[0] ?? ZERO
	const reads = new Map<string, number[]>()
	for (const [index, { terms }] of relations.entries()) if (terms.length > 1) for (const key of new Set(terms.map(([key]) => key))) reads.set(key, [...reads.get(key) ?? [], index])
	for (let at = 0; at < queue.length; at++) {
		const { key, value, used } = queue[at]!
		for (const index of reads.get(key) ?? []) {
			if (used.has(index)) continue
			const { constant, terms } = relations[index]!
			const next = new Set([...used, index])
			for (const [from, [driver, by]] of terms.entries()) if (driver === key) for (const [to, [target, own]] of terms.entries()) {
				if (to === from) continue
				const even = [by, own].every(item => item.top === item.bottom || item.top === -item.bottom)
				let sums = (even ? [value] : [value, plus(value, step(key)), plus(value, minus(step(key)))]).map(item => plus(constant, times(item, by)))
				for (const [other, [rest, times_]] of terms.entries()) if (other !== from && other !== to) {
					const options = [nominal(rest), ...numbers.get(rest)?.values() ?? []]
					if (sums.length * options.length > MOST_MIXES) cut.add(target)
					sums = sums.flatMap(sum => options.map(option => plus(sum, times(option, times_)))).slice(0, MOST_MIXES)
				}
				for (const sum of sums) put(target, over(minus(sum), own), next)
			}
		}
	}
	return { numbers: new Map([...numbers].map(([key, own]) => [key, [...own.values()]])), cut }
}

/** 一個值的係數是一的項。 */
export const oneOf = (key: string, by: 1 | -1 = 1): readonly [string, Rational] => [key, whole(by)]
