import { defineLifecycle, getReachableStateCount, verifyLifecycleAssertions } from 'bedrock/lifecycle'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import { compileLifecycle } from '../src/platform/semantic/lifecycle-compile'
import { lifecycleElementsDigest, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { importLegacyLifecycle } from '../src/platform/semantic/lifecycle-import'
import { legacyLifecycleArbitrary, legacyLifecycleArbitraryWith, type LegacyLifecycle } from './support/lifecycle-arbitrary'
import { analyzeCompiled, fixedIds, omit } from './support/lifecycle-elements'

// 驗收依據（F-04a，docs/plan/phase-1.md）：
// - (3) 匯入器和編譯器的來回轉換性質測試：隨機的舊格式（Config 加上外殼，含三層以內的巢狀合成、重用 def、多條 route、signal、
//   各種 predicate、fold 的鏈和循環）匯入之後用 `key` 名稱編譯，Config 和外殼都逐字相同；用 ID 名稱編譯的結果再匯入、再用 `key`
//   名稱編譯，和 ID 名稱的結果相同（兩種名稱只差名稱）。巢狀 defs 攤平之後行為不變；遮蔽（同名的宣告）無法攤平，匯入拒絕。
// - (4) 兩種名稱的分析結果相同（D337），隨機模型上也成立；任意改 `key` 不改變 ID 名稱的任何輸出（D337）。
// - (5) digest（D323、D339）：只改 `key` 和說明不變。

const RUNS = Number(process.env.SPECDESK_PROPERTY_RUNS ?? 150)
/** 每次 30 ms 的餘裕（最大的隨機模型分析一次約 10–20 ms），`SPECDESK_PROPERTY_RUNS=5000` 也不會逾時。 */
const TIMEOUT = Math.max(30_000, RUNS * 30)
const canonical = canonicalJsonStringify

function imported(input: Parameters<typeof importLegacyLifecycle>[0], seed = 0): LifecycleElements {
	const result = importLegacyLifecycle(input, { newId: fixedIds(seed) })
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
	return result.value
}

/** 舊格式明寫的 `necessary: false` 在 D277 下等於沒寫（編譯回來的外殼只寫 `true`）。 */
function withoutExploratoryMarks(legacy: LegacyLifecycle): unknown {
	if (legacy.assertions === undefined) return legacy
	const marks = Object.fromEntries(Object.entries(legacy.assertions as Record<string, { necessary: boolean }>).filter(([, mark]) => mark.necessary))
	const rest = omit(legacy, ['assertions'])
	return Object.keys(marks).length > 0 ? { ...rest, assertions: marks } : rest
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

/**
 * 兩種名稱的分析（對回元素），不含見證路徑和 compact 之後的案例數（D351；fixture 上另外比對）。衍生路徑碰到預算時，花掉多少
 * work 和探索順序有關，所以預算邊界上可能一邊截斷、一邊完成（5,000 次的隨機模型找得到：一邊截斷、一邊完成 687 個案例）；
 * 這和 D351 寫的「預算邊界上『行為 error』和『檢查沒有完成』可能不同」同一類，任一邊截斷時那一種覆蓋只比「有截斷」。
 */
function bothNamings(elements: LifecycleElements) {
	const byKey = omit(analyzeCompiled(compileLifecycle(elements, 'key')), ['paths', 'compactCases'])
	const byId = omit(analyzeCompiled(compileLifecycle(elements, 'id')), ['paths', 'compactCases'])
	const cases = (result: Record<string, unknown>) => result.cases as Record<'effects' | 'global', number | string> | undefined
	for (const coverage of ['effects', 'global'] as const) {
		if (typeof cases(byKey)?.[coverage] === 'number' && typeof cases(byId)?.[coverage] === 'number') continue
		for (const result of [byKey, byId]) {
			if (!cases(result)) continue
			result.cases = { ...cases(result), [coverage]: 'truncated' }
			if (coverage === 'effects') result.effectCases = 'truncated'
		}
	}
	return { byKey, byId }
}

describe('匯入器和編譯器的來回轉換（F-04a (3)）', () => {
	it('舊格式 → 匯入 → key 名稱編譯：Config 和外殼逐字相同', { timeout: TIMEOUT }, () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, (legacy) => {
			const compiled = compileLifecycle(imported(legacy), 'key')
			expect(canonical(compiled.data)).toBe(canonical(withoutExploratoryMarks(legacy)))
		}), { numRuns: RUNS })
	})

	it('ID 名稱編譯的結果再匯入、用 key 名稱編譯，和 ID 名稱的結果相同', { timeout: TIMEOUT }, () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, fc.nat(1000), (legacy, seed) => {
			const byId = compileLifecycle(imported(legacy), 'id')
			const again = compileLifecycle(imported(byId.data, seed + 1), 'key')
			expect(canonical(again.data)).toBe(canonical(byId.data))
		}), { numRuns: RUNS })
	})

	it('巢狀 defs 攤平之後行為不變：可達狀態數、define() 的診斷碼、assertion 的結果、是否有效都和原本的 Config 相同', { timeout: TIMEOUT }, () => {
		const summary = (config: unknown) => {
			const definition = defineLifecycle(config)
			const codes = definition.diagnostics.map(item => `${item.severity}:${item.code}`).sort()
			if (!definition.valid) return { valid: false, codes: definition.diagnostics.some(item => item.severity === 'error') ? ['error'] : codes }
			return { valid: true, codes, reachable: String(getReachableStateCount(definition)), assertions: verifyLifecycleAssertions(definition).results.map(result => result.status).sort() }
		}
		fc.assert(fc.property(legacyLifecycleArbitraryWith({ nestedDefs: true }), (legacy) => {
			expect(summary(compileLifecycle(imported(legacy), 'key').config)).toEqual(summary(legacy.model))
		}), { numRuns: RUNS })
	})

	it('遮蔽（巢狀 defs 宣告和外層同名的機器）無法攤平：匯入回報 key 重複，不會默默合併', { timeout: TIMEOUT }, () => {
		fc.assert(fc.property(legacyLifecycleArbitraryWith({ shadow: true }), (legacy) => {
			const rootDefs = (legacy.model as { defs?: Record<string, { defs?: Record<string, unknown> }> }).defs ?? {}
			const shadowed = Object.values(rootDefs).some(decl => Object.keys(decl.defs ?? {}).some(name => Object.hasOwn(rootDefs, name)))
			const result = importLegacyLifecycle(legacy, { newId: fixedIds() })
			if (!shadowed) expect(result.ok).toBe(true)
			else expect(!result.ok && result.diagnostics.map(item => item.code)).toContain('lifecycle.duplicate_key')
		}), { numRuns: RUNS })
	})
})

describe('匯入共用 FSM 的外殼（D350）', () => {
	it('共用的 FSM 只在部分 member 路徑寫了外殼：匯入必定拒絕（有寫和沒寫也算不同）', { timeout: TIMEOUT }, () => {
		fc.assert(fc.property(legacyLifecycleArbitraryWith({ partialStates: true }), (legacy) => {
			const result = importLegacyLifecycle(legacy, { newId: fixedIds() })
			expect(!result.ok && result.diagnostics.map(item => item.code)).toEqual(['lifecycle.import_conflict'])
		}), { numRuns: RUNS })
	})
})

describe('兩種名稱的分析結果相同，改 key 不改變 ID 名稱的輸出（F-04a (4)、D337）', () => {
	it('隨機模型：對回元素之後，define() 診斷、可達狀態、可用事件表、案例數、assertion 結果、lint 標出的項目相同', { timeout: TIMEOUT }, () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, (legacy) => {
			const { byKey, byId } = bothNamings(imported(legacy))
			expect(byId).toEqual(byKey)
		}), { numRuns: RUNS })
	})


	it('隨機模型：改 key 和說明之後，ID 名稱的 Config、給現有分析的資料（說明以外）、衍生路徑逐字相同', { timeout: TIMEOUT }, () => {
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
