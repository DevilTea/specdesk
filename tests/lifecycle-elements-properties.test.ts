import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import { compileLifecycle } from '../src/platform/semantic/lifecycle-compile'
import { lifecycleElementsDigest, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { importLegacyLifecycle } from '../src/platform/semantic/lifecycle-import'
import { legacyLifecycleArbitrary } from './support/lifecycle-arbitrary'
import { analyzeCompiled, fixedIds, omit } from './support/lifecycle-elements'

// 驗收依據（F-04a，docs/plan/phase-1.md）：
// - (3) 匯入器和編譯器的來回轉換性質測試：隨機的舊格式（Config 加上外殼，含巢狀合成、重用 def、routes、signal、各種 predicate、
//   fold 的鏈和循環）匯入之後用 `key` 名稱編譯，Config 和外殼都逐字相同；用 ID 名稱編譯的結果再匯入、再用 `key` 名稱編譯，和
//   ID 名稱的結果相同（兩種名稱只差名稱）。
// - (4) 兩種名稱的分析結果相同（D337），隨機模型上也成立；任意改 `key` 不改變 ID 名稱的任何輸出（D337）。
// - (5) digest（D323、D339）：只改 `key` 和說明不變。

const RUNS = Number(process.env.SPECDESK_PROPERTY_RUNS ?? 150)
const canonical = canonicalJsonStringify

function imported(input: Parameters<typeof importLegacyLifecycle>[0], seed = 0): LifecycleElements {
	const result = importLegacyLifecycle(input, { newId: fixedIds(seed) })
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
	return result.value
}

/** 每個元素的 `key` 換成不重複的新名稱、說明換成別的文字（ID、結構、旗標不動）。 */
function rewriteWording(elements: LifecycleElements, salt: number): LifecycleElements {
	const copy = structuredClone(elements) as unknown as Record<string, unknown> & { machines: Record<string, Record<string, unknown>> }
	let counter = salt
	const next = () => `k${counter++}`
	copy.subject = { title: `主體 ${salt}`, summary: `摘要 ${salt}` }
	copy.notes = `備註 ${salt}`
	for (const machine of Object.values(copy.machines)) {
		machine.key = next()
		machine.title = `機器 ${salt}`
		for (const field of ['states', 'members', 'events', 'signals', 'observables', 'assertions']) {
			for (const element of Object.values((machine[field] ?? {}) as Record<string, Record<string, unknown>>)) {
				element.key = next()
				// 敘述有沒有寫會改變 lint（缺用語），所以只換已經有的敘述。
				if (field === 'states' && Object.hasOwn(element, 'narrative')) element.narrative = `敘述 ${salt}`
				if (field === 'members' || field === 'observables' || field === 'assertions') element.title = `說明 ${salt}`
				if (field === 'events' && Object.hasOwn(element, 'title')) element.title = `事件 ${salt}`
			}
		}
	}
	return copy as unknown as LifecycleElements
}

describe('匯入器和編譯器的來回轉換（F-04a (3)）', () => {
	it('舊格式 → 匯入 → key 名稱編譯：Config 和外殼逐字相同', () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, (legacy) => {
			const compiled = compileLifecycle(imported(legacy), 'key')
			expect(canonical(compiled.data)).toBe(canonical(legacy))
		}), { numRuns: RUNS })
	})

	it('ID 名稱編譯的結果再匯入、用 key 名稱編譯，和 ID 名稱的結果相同', () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, fc.nat(1000), (legacy, seed) => {
			const byId = compileLifecycle(imported(legacy), 'id')
			const again = compileLifecycle(imported(byId.data, seed + 1), 'key')
			expect(canonical(again.data)).toBe(canonical(byId.data))
		}), { numRuns: RUNS })
	})
})

describe('兩種名稱的分析結果相同，改 key 不改變 ID 名稱的輸出（F-04a (4)、D337）', () => {
	it('隨機模型：對回元素之後，define() 診斷、可達狀態、可用事件表、案例數、assertion 結果、lint 標出的項目相同', () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, (legacy) => {
			const elements = imported(legacy)
			// compact 之後的案例數取決於見證路徑（見 analyzeCompiled 的說明），不在名稱無關的範圍內；fixture 上另外比對。
			const byKey = omit(analyzeCompiled(compileLifecycle(elements, 'key')), ['paths', 'compactCases'])
			const byId = omit(analyzeCompiled(compileLifecycle(elements, 'id')), ['paths', 'compactCases'])
			expect(byId).toEqual(byKey)
		}), { numRuns: RUNS })
	})

	it('隨機模型：改 key 和說明之後，ID 名稱的 Config、給現有分析的資料（說明以外）、衍生路徑逐字相同', () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, fc.nat(1000), (legacy, salt) => {
			const elements = imported(legacy)
			const renamed = rewriteWording(elements, salt)
			const before = compileLifecycle(elements, 'id')
			const after = compileLifecycle(renamed, 'id')
			expect(JSON.stringify(after.config)).toBe(JSON.stringify(before.config))
			const behavior = (data: typeof before.data) => JSON.stringify({ ...data, subject: undefined, notes: undefined, events: Object.fromEntries(Object.entries(data.events ?? {}).map(([name, entry]) => [name, { ...entry, title: entry.title === undefined ? undefined : '' }])), states: Object.fromEntries(Object.entries(data.states ?? {}).map(([name, entry]) => [name, { ...entry, narrative: entry.narrative === undefined ? undefined : '' }])) })
			expect(behavior(after.data)).toBe(behavior(before.data))
			const left = analyzeCompiled(before) as Record<string, unknown> & { diagnostics: { message: string }[] }
			const right = analyzeCompiled(after) as Record<string, unknown> & { diagnostics: { message: string }[] }
			const withoutMessages = (result: typeof left) => ({ ...result, diagnostics: result.diagnostics.map(item => ({ ...item, message: '' })) })
			expect(withoutMessages(right)).toEqual(withoutMessages(left))
			expect(lifecycleElementsDigest(renamed)).toBe(lifecycleElementsDigest(elements))
		}), { numRuns: RUNS })
	})
})
