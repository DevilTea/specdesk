import { describe, expect, it } from 'vitest'

import { compareRules, evenRanks, isRank, MAX_RANK_LENGTH, RANK_DIGITS, rankBetween, ranksBetween } from '../src/platform/semantic/rule-rank'

// 驗收依據：11 §2「`rank`」〔推得：D321、D57〕：只在同一個 parent 底下比較；同值時依 ID 排序；工具算出夾在鄰居之間的鍵。鍵的寫法是
// 實作細節（11 §2、D54）：rocicorp fractional-indexing 的格式，`0-9A-Za-z`，依 code unit 比較，長度 1–128；整數部分的長度由第一個
// 字元決定，小數部分不能以 `0` 結尾。一直加在最後時只遞增整數部分，鍵維持很短（PR #123 review 第 6 點）。

/** 固定 seed 的偽亂數（測試可以重現）。 */
function random(seed: number): () => number {
	let state = seed
	return () => {
		state = (state * 1103515245 + 12345) % 2147483648
		return state / 2147483648
	}
}

describe('Rule order keys (11 §2, D321)', () => {
	it('accepts only keys of 1–128 characters of 0-9, A-Z, a-z: an integer part as long as its head says, then a fraction not ending in 0', () => {
		for (const valid of ['a0', 'a1V', 'b00', 'Zz', 'A000000000000000000000000001', 'z'.repeat(MAX_RANK_LENGTH)]) expect(isRank(valid), valid).toBe(true)
		// 'a' 的整數部分要 2 個字元；'a00' 的小數部分以 0 結尾；'0' 不是合法的開頭；A 加 26 個 0 是最小的整數，本身不能當鍵。
		for (const invalid of ['', 'a', '0', 'a00', 'b0', 'a-b', 'é', `A${'0'.repeat(26)}`, 'z'.repeat(MAX_RANK_LENGTH + 1), 3, undefined]) expect(isRank(invalid), String(invalid)).toBe(false)
		// 數字 < 大寫 < 小寫（code unit）。
		expect([...RANK_DIGITS].sort().join('')).toBe(RANK_DIGITS)
	})

	it('always finds a key strictly between two different keys, and before the first or after the last', () => {
		const next = random(7)
		let keys = [rankBetween(undefined, undefined)!]
		for (let step = 0; step < 2000; step++) {
			const position = Math.floor(next() * (keys.length + 1))
			const key = rankBetween(keys[position - 1], keys[position])
			if (key === undefined) break
			expect(isRank(key)).toBe(true)
			if (position > 0) expect(keys[position - 1]! < key).toBe(true)
			if (position < keys.length) expect(key < keys[position]!).toBe(true)
			keys = [...keys.slice(0, position), key, ...keys.slice(position)]
		}
		expect(keys.length).toBeGreaterThan(1000)
	})

	it('gives no key between equal or out-of-order neighbours, next to an invalid key, or when the result would pass the cap, so the caller reassigns', () => {
		expect(rankBetween('a2', 'a2')).toBeUndefined()
		expect(rankBetween('a4', 'a2')).toBeUndefined()
		expect(rankBetween('a00', undefined)).toBeUndefined()
		expect(rankBetween('z'.repeat(MAX_RANK_LENGTH), undefined)).toBeUndefined()
		// 最小整數的前一個：遞減會得到不能當鍵的 `A` 加 26 個 0，不回傳它（review F2）。
		const almostSmallest = `A${'0'.repeat(25)}1`
		expect(isRank(almostSmallest)).toBe(true)
		expect(rankBetween(undefined, almostSmallest)).toBeUndefined()
		expect(ranksBetween(undefined, almostSmallest, 2)).toBeUndefined()
	})

	it('keeps keys short when Rules keep being added at the end or at the start (review 6)', () => {
		let last: string | undefined
		let first: string | undefined
		for (let step = 0; step < 5000; step++) {
			last = rankBetween(last, undefined)!
			first = rankBetween(undefined, first)!
		}
		expect(last).toMatch(/^[a-z]/u)
		expect(last!.length).toBeLessThanOrEqual(4)
		expect(first!.length).toBeLessThanOrEqual(4)
		expect(rankBetween(undefined, undefined)).toBe('a0')
		expect(rankBetween('a0', undefined)).toBe('a1')
		expect(rankBetween(undefined, 'a0')).toBe('Zz')
		// 中間插入照舊用小數部分。
		expect(rankBetween('a0', 'a1')).toBe('a0V')
	})

	it('gives the keys for a run of tied Rules strictly between the neighbouring different keys (review 2)', () => {
		const keys = ranksBetween('a2', 'a4', 5)!
		expect(keys).toHaveLength(5)
		expect(keys.every(isRank)).toBe(true)
		for (const [index, key] of keys.entries()) {
			expect(key > (keys[index - 1] ?? 'a2')).toBe(true)
			expect(key < 'a4').toBe(true)
		}
		expect(ranksBetween(undefined, 'a2', 3)!.every(key => key < 'a2')).toBe(true)
		expect(ranksBetween('a2', undefined, 3)!.every(key => key > 'a2')).toBe(true)
		expect(ranksBetween('a4', 'a2', 1)).toBeUndefined()
		expect(ranksBetween('z'.repeat(MAX_RANK_LENGTH), undefined, 2)).toBeUndefined()
	})

	it('reassigns short increasing keys for any count', () => {
		for (const count of [1, 2, 61, 62, 63, 1000, 4000]) {
			const keys = evenRanks(count)
			expect(keys).toHaveLength(count)
			expect(keys.every(isRank)).toBe(true)
			expect(keys.every(key => key.length <= 4)).toBe(true)
			for (let index = 1; index < keys.length; index++) expect(keys[index - 1]! < keys[index]!).toBe(true)
		}
	})

	it('orders by rank, then by ID; the same set sorts the same whatever the input order (F-01 acceptance 3)', () => {
		const rules = [
			{ id: '0190000a-0000-7000-8000-000000000002', rank: 'a2' },
			{ id: '0190000a-0000-7000-8000-000000000001', rank: 'a2' },
			{ id: '0190000a-0000-7000-8000-000000000003', rank: 'a0' },
			{ id: '0190000a-0000-7000-8000-000000000004', rank: 'not valid' },
		]
		const expected = ['0190000a-0000-7000-8000-000000000003', '0190000a-0000-7000-8000-000000000001', '0190000a-0000-7000-8000-000000000002', '0190000a-0000-7000-8000-000000000004']
		expect([...rules].sort(compareRules).map(rule => rule.id)).toEqual(expected)
		expect([...rules].reverse().sort(compareRules).map(rule => rule.id)).toEqual(expected)
	})
})
