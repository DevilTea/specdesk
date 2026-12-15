import { describe, expect, it } from 'vitest'

import { INLINE_ASSET_MEDIA_TYPES } from '../src/domain/asset-inline'
import { assetContentUrl, FIXTURE_JSON_DISPLAY_LIMIT, jsonDisplay, referencingNodes, topicReferenceViews } from '../app/utils/topic-fixture-view'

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

// 驗收依據（10 §2、D153）：截圖和手繪稿是主題的參考資料，看主題的人要看得到：顯示 Asset 的名稱，點陣圖在新分頁開啟、其他類型下載
// （和 Asset 面板一樣）；找不到的 Asset 不能假裝有名稱，已刪除的要標出來；手改的主題檔可能有重複的 ID，每一筆的 key 不能重複。
describe('the reference Assets of a topic (P1-27; 10 §2, D153)', () => {
	const png = { id: 'a1', name: 'sketch.png', mediaType: 'image/png', digest: 'sha256:1', deleted: false }
	const pdf = { id: 'a2', name: 'notes.pdf', mediaType: 'application/pdf', digest: 'sha256:2', deleted: false }
	const gone = { id: 'a3', name: 'old.png', mediaType: 'image/png', digest: 'sha256:3', deleted: true }

	it('names each referenced Asset, opens raster images, downloads other types and marks deleted ones', () => {
		expect(topicReferenceViews(['a1', 'a2', 'a3', 'zz'], [pdf, png, gone], INLINE_ASSET_MEDIA_TYPES)).toEqual([
			{ key: '0:a1', id: 'a1', state: 'asset', asset: png, open: 'inline' },
			{ key: '1:a2', id: 'a2', state: 'asset', asset: pdf, open: 'download' },
			{ key: '2:a3', id: 'a3', state: 'asset', asset: gone, open: undefined },
			{ key: '3:zz', id: 'zz', state: 'missing' },
		])
	})

	it('shows only IDs, without calling them missing, while the Asset list is not known', () => {
		expect(topicReferenceViews(['a1'], undefined, INLINE_ASSET_MEDIA_TYPES)).toEqual([{ key: '0:a1', id: 'a1', state: 'unknown' }])
		expect(topicReferenceViews(['a1'], [], INLINE_ASSET_MEDIA_TYPES)).toEqual([{ key: '0:a1', id: 'a1', state: 'missing' }])
	})

	it('gives a repeated reference its own key', () => {
		const keys = topicReferenceViews(['a1', 'a1'], [png], INLINE_ASSET_MEDIA_TYPES).map(view => view.key)
		expect(new Set(keys).size).toBe(2)
	})

	it('builds the content address the way the Asset panel does, with the digest against stale caches', () => {
		expect(assetContentUrl('/api/projects/p/change-sets/c/assets', { id: 'a/1', digest: 'sha256:ab+c' })).toBe('/api/projects/p/change-sets/c/assets/a%2F1/content?v=sha256%3Aab%2Bc')
	})
})
