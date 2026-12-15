import { describe, expect, it } from 'vitest'

import { FIXTURE_JSON_DISPLAY_LIMIT, jsonDisplay, referencingNodes } from '../app/utils/topic-fixture-view'

// 驗收依據（P1-27；D142：範例資料顯示 JSON 和被誰引用）：範例資料的值最多是 2 MiB 的檔案（19 §4），面板不能把整份塞進畫面讓頁面卡住，
// 只顯示開頭時要寫出來；引用的節點每個只列一次。

describe('the example data JSON shown on the change set page (P1-27, D142)', () => {
	it('shows a small value whole, indented', () => {
		expect(jsonDisplay({ a: [1, 2] })).toEqual({ text: '{\n  "a": [\n    1,\n    2\n  ]\n}', total: 29, truncated: false })
		expect(jsonDisplay(null)).toEqual({ text: 'null', total: 4, truncated: false })
		expect(jsonDisplay('文字')).toEqual({ text: '"文字"', total: 4, truncated: false })
	})

	it('keeps only the start of a large value, cut at a line end, and says how long the whole is', () => {
		const value = Array.from({ length: 20_000 }, (_, index) => ({ id: index, name: `item ${index}` }))
		const full = JSON.stringify(value, null, 2)
		expect(full.length).toBeGreaterThan(FIXTURE_JSON_DISPLAY_LIMIT)
		const shown = jsonDisplay(value)
		expect(shown.truncated).toBe(true)
		expect(shown.total).toBe(full.length)
		expect(shown.text.length).toBeLessThanOrEqual(FIXTURE_JSON_DISPLAY_LIMIT)
		expect(shown.text.length).toBeGreaterThan(FIXTURE_JSON_DISPLAY_LIMIT / 2)
		expect(full.startsWith(shown.text)).toBe(true)
		// 切在換行之前：下一個字元就是換行。
		expect(full[shown.text.length]).toBe('\n')
		expect(jsonDisplay([1, 2, 3], 5)).toEqual({ text: '[\n  1', total: 17, truncated: true })
	})

	it('cuts one very long line by characters, never inside a surrogate pair', () => {
		const long = '😀'.repeat(100)
		const shown = jsonDisplay(long, 10)
		expect(shown).toMatchObject({ truncated: true, total: 202 })
		// `"` 加上四個半的表情符號：第十個 code unit 是高代理，往前退一格。
		expect(shown.text).toBe(`"${'😀'.repeat(4)}`)
		expect(jsonDisplay('x'.repeat(50), 10).text).toBe(`"${'x'.repeat(9)}`)
	})
})

describe('the nodes that refer to a topic or a dataset (P1-27; 10 §4, D142)', () => {
	it('lists each node once, in the order first seen, with how often it refers', () => {
		expect(referencingNodes([
			{ kind: 'feature', id: 'f1', path: '/derivedFrom/0' },
			{ kind: 'scenario', id: 's1', path: '/fixtures/0' },
			{ kind: 'scenario', id: 's1', path: '/fixtures/1' },
			{ kind: 'story', id: 'st', path: '/derivedFrom/0' },
		])).toEqual([{ kind: 'feature', id: 'f1', count: 1 }, { kind: 'scenario', id: 's1', count: 2 }, { kind: 'story', id: 'st', count: 1 }])
		expect(referencingNodes([])).toEqual([])
	})
})
