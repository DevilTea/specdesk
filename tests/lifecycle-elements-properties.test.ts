import { defineLifecycle, getReachableStateCount, verifyLifecycleAssertions } from 'bedrock/lifecycle'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import { CHECK_LIMITS_DEFAULT, lifecycleLimitsFor, setCheckLimits } from '../src/platform/semantic/check-limits'
import { compileLifecycle } from '../src/platform/semantic/lifecycle-compile'
import { lifecycleElementsDigest, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { importLegacyLifecycle } from '../src/platform/semantic/lifecycle-import'
import { LIFECYCLE_FINDING_LIST_LIMIT, lintLifecycle } from '../src/platform/semantic/lifecycle-lint'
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
	// assertion 照名稱的排序一條一條查，共用一份工作量（bedrock `verifyLifecycleAssertions`）：用完時哪幾條已經查完、哪幾條是「檢查沒有
	// 完成」由名稱的順序決定（和截斷的衍生路徑同一類，D337、D351〔判讀〕）。所以只比兩種名稱都查完的那幾條；一邊沒有完成的不比結果。
	const assertions = (result: Record<string, unknown>) => result.assertions as Record<string, string> | undefined
	const keyed = assertions(byKey)
	const ided = assertions(byId)
	if (keyed && ided) {
		for (const element of new Set([...Object.keys(keyed), ...Object.keys(ided)])) {
			if (keyed[element] !== ided[element] && (keyed[element] === 'incomplete' || ided[element] === 'incomplete')) keyed[element] = ided[element] = 'incomplete'
		}
	}
	return { byKey, byId }
}

// 性質的產生器和存成 fixture 的反例都是照 1,000,000 工作量調的：整個檔案把 Lifecycle 的工作量上限設回這個數字（D421）。
beforeEach(() => { setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 }) })
afterEach(() => { setCheckLimits(undefined) })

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

	// 上面的性質在 CI 上抽到的反例（seed -293479689）：assertion 共用的工作量用完時，key 名稱先查到一條失敗，ID 名稱的順序在查到它之前就用完，
	// 回報「檢查沒有完成」。重放那一次，確認兩邊都查完的結果相同。
	it('assertion 共用的工作量用完時：只比兩種名稱都查完的 assertion（重放 CI 上的反例）', { timeout: TIMEOUT }, () => {
		fc.assert(fc.property(legacyLifecycleArbitrary, (legacy) => {
			const { byKey, byId } = bothNamings(imported(legacy))
			expect(byId).toEqual(byKey)
		}), { seed: -293479689, path: '25', endOnFailure: true })
	})

	// 上面的性質在 CI 上抽到的反例（seed 748282864）縮成固定的例子：同一種 lint 診斷超過列出的上限時，列出哪幾筆照 member 路徑的
	// 走訪順序，順序跟著名稱的排序走，所以兩種名稱列出的那幾筆可以不同。名稱無關的是總數（D337、D351〔判讀〕）。
	it('同一種 lint 診斷超過列出的上限：兩種名稱列出的項目可以不同，總數和其他結果相同', () => {
		// 兩個 member 共用一個 30 個狀態的 FSM，狀態都沒有敘述：60 筆缺用語，只列 50 筆。`b` 先宣告（ID 比較小）、`a` 的 key 排前面。
		const states = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`s${index}`, { on: { go: `s${(index + 1) % 30}` } }]))
		const legacy = {
			subject: { title: '兩個 member', summary: '共用一個 FSM。' },
			model: { kind: 'composition', id: 'root', members: { b: 'm', a: 'm' }, events: { goB: [{ member: 'b', event: 'go' }], goA: [{ member: 'a', event: 'go' }] }, defs: { m: { kind: 'fsm', id: 'm', initial: 's0', states } } },
		}
		const elements = imported(legacy as Parameters<typeof importLegacyLifecycle>[0])
		const listedStates = (naming: 'key' | 'id') => {
			const compiled = compileLifecycle(elements, naming)
			const found = lintLifecycle(compiled.data, defineLifecycle(compiled.config)).findings
			expect(found.filter(item => item.code === 'lifecycle.more_findings').map(item => item.message)).toEqual(['10 more lifecycle.state_wording_missing findings are not listed.'])
			return found.filter(item => item.code === 'lifecycle.state_wording_missing').map(item => canonical(compiled.locateDataPointer(item.path))).sort()
		}
		expect(listedStates('key')).toHaveLength(LIFECYCLE_FINDING_LIST_LIMIT)
		expect(listedStates('id')).not.toEqual(listedStates('key'))
		const { byKey, byId } = bothNamings(elements)
		expect(byKey.lintItems).toContainEqual({ code: 'lifecycle.state_wording_missing', total: 60 })
		expect(byId).toEqual(byKey)
	})

	// 同一個性質抽到的另一個反例（seed 534253302，模型存成 fixture）：兩種名稱都在同一個機器上用完預算、檢查沒有完成，但先用完的
	// 預算不同（探索順序跟著名稱的排序走），訊息因此不同。fixture 是照 1,000,000 工作量找到的，所以這裡指定這個上限。預算邊界上的差異 D351 已經允許；名稱無關的是「這裡的檢查沒有完成」。
	it('預算邊界上兩種名稱先用完的預算可以不同：只比「檢查沒有完成」和位置，不比訊息（D351）', () => {
		const legacy = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'lifecycle-counterexamples', 'budget-message.json'), 'utf8')) as Parameters<typeof importLegacyLifecycle>[0]
		const elements = imported(legacy)
		const incomplete = (naming: 'key' | 'id') => defineLifecycle(compileLifecycle(elements, naming).config, { validation: lifecycleLimitsFor(1_000_000) }).diagnostics.filter(item => item.severity === 'incomplete').map(item => [item.code, item.message])
		expect(incomplete('key')).toEqual([['VALIDATION_BUDGET_EXCEEDED', 'Validation work budget exhausted.']])
		expect(incomplete('id')).toEqual([['VALIDATION_BUDGET_EXCEEDED', 'Engine work budget exhausted.']])
		const { byKey, byId } = bothNamings(elements)
		expect(byKey.diagnostics).toEqual([{ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', location: expect.objectContaining({ machine: expect.any(String) }) }])
		expect(byId).toEqual(byKey)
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
