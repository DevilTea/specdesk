import { describe, expect, it } from 'vitest'

import { compareRules, evenRanks, isRank, MAX_RANK_LENGTH, RANK_DIGITS, rankBetween } from '../src/platform/semantic/rule-rank'

// 驗收依據：11 §2「`rank`」〔推得：D321、D57〕：只在同一個 parent 底下比較；同值時依 ID 排序；工具算出夾在鄰居之間的鍵。鍵的寫法是
// 實作細節（D54），照 F-00 設計提案 §1.5：`0-9A-Za-z`，依 code unit 比較，長度 1–128，最後一個字元不能是 `0`。

/** 固定 seed 的偽亂數（測試可以重現）。 */
function random(seed: number): () => number {
	let state = seed
	return () => {
		state = (state * 1103515245 + 12345) % 2147483648
		return state / 2147483648
	}
}

describe('Rule order keys (11 §2, D321)', () => {
	it('accepts only 1–128 characters of 0-9, A-Z, a-z not ending in 0', () => {
		for (const valid of ['V', '1', 'a0V', 'z'.repeat(MAX_RANK_LENGTH)]) expect(isRank(valid), valid).toBe(true)
		for (const invalid of ['', '0', 'a0', 'a-b', 'é', 'z'.repeat(MAX_RANK_LENGTH + 1), 3, undefined]) expect(isRank(invalid), String(invalid)).toBe(false)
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

	it('gives no key between equal or out-of-order neighbours, or when the result would pass the cap, so the caller reassigns', () => {
		expect(rankBetween('V', 'V')).toBeUndefined()
		expect(rankBetween('k', 'V')).toBeUndefined()
		expect(rankBetween('a0', undefined)).toBeUndefined()
		expect(rankBetween('z'.repeat(MAX_RANK_LENGTH), undefined)).toBeUndefined()
	})

	it('reassigns evenly spaced increasing keys for any count', () => {
		for (const count of [1, 2, 61, 62, 63, 1000, 4000]) {
			const keys = evenRanks(count)
			expect(keys).toHaveLength(count)
			expect(keys.every(isRank)).toBe(true)
			for (let index = 1; index < keys.length; index++) expect(keys[index - 1]! < keys[index]!).toBe(true)
		}
	})

	it('orders by rank, then by ID; the same set sorts the same whatever the input order (F-01 acceptance 3)', () => {
		const rules = [
			{ id: '0190000a-0000-7000-8000-000000000002', rank: 'V' },
			{ id: '0190000a-0000-7000-8000-000000000001', rank: 'V' },
			{ id: '0190000a-0000-7000-8000-000000000003', rank: 'F' },
			{ id: '0190000a-0000-7000-8000-000000000004', rank: 'not valid' },
		]
		const expected = ['0190000a-0000-7000-8000-000000000003', '0190000a-0000-7000-8000-000000000001', '0190000a-0000-7000-8000-000000000002', '0190000a-0000-7000-8000-000000000004']
		expect([...rules].sort(compareRules).map(rule => rule.id)).toEqual(expected)
		expect([...rules].reverse().sort(compareRules).map(rule => rule.id)).toEqual(expected)
	})
})
