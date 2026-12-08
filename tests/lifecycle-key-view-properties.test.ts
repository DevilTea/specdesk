import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { importLegacyLifecycle } from '../src/platform/semantic/lifecycle-import'
import { lifecycleFromKeyView, lifecycleKeyView } from '../src/platform/semantic/lifecycle-key-view'
import { legacyLifecycleArbitrary } from './support/lifecycle-arbitrary'
import { fixedIds, importCrossModel, importFixture, LEGACY_LIFECYCLE_FIXTURES, withoutIds } from './support/lifecycle-elements'

// 驗收依據（F-04b review）：key 檢視（11 §7.2「MCP 的 key 檢視」，D323、D342）和存放的元素格式來回轉換逐字相同。
// - 帶 `id` 的 key 檢視寫回同一份 Lifecycle：元素格式逐字相同，再讀成 key 檢視也逐字相同。
// - 不帶 `id` 的 key 檢視寫回同一份 Lifecycle：每個元素照同範圍同 `key` 對到原本的 ID（D342），元素格式逐字相同。
// - 不帶 `id` 的 key 檢視當成新的 Lifecycle：ID 全部重新配發，拿掉 `id` 之後的 key 檢視逐字相同。
// 樣本：四份 fixture、試作最大的模型（cross）和隨機的 Lifecycle（舊格式的產生器匯入之後，含巢狀合成、重用 def、route、signal、predicate、fold）。

const RUNS = Number(process.env.SPECDESK_PROPERTY_RUNS ?? 150)
const TIMEOUT = Math.max(30_000, RUNS * 30)
const canonical = canonicalJsonStringify

function roundTrips(doc: LifecycleElements): void {
	const view = lifecycleKeyView(doc)
	const unexpected = () => {
		throw new Error('a write that keeps every element must not issue a new ID')
	}
	const withIds = lifecycleFromKeyView(structuredClone(view), doc, unexpected).data
	expect(canonical(withIds)).toBe(canonical(doc))
	expect(canonical(lifecycleKeyView(withIds))).toBe(canonical(view))
	const bare = withoutIds(view)
	expect(canonical(lifecycleFromKeyView(structuredClone(bare), doc, unexpected).data)).toBe(canonical(doc))
	const created = lifecycleFromKeyView(structuredClone(bare), undefined, fixedIds(7)).data
	expect(canonical(withoutIds(lifecycleKeyView(created)))).toBe(canonical(bare))
}

describe('key view round trips (11 §7.2, D323, D342)', () => {
	it('round-trips the four fixtures and the largest spike model word for word, with and without ids', () => {
		for (const name of LEGACY_LIFECYCLE_FIXTURES) roundTrips(importFixture(name))
		roundTrips(importCrossModel())
	})

	it('round-trips random Lifecycles word for word, with and without ids', { timeout: TIMEOUT }, () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, fc.nat(1000), (legacy, seed) => {
			const result = importLegacyLifecycle(legacy, { newId: fixedIds(seed) })
			if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
			roundTrips(result.value)
		}), { numRuns: RUNS })
	})
})
