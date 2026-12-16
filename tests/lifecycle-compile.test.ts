import { describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import { compileLifecycle } from '../src/platform/semantic/lifecycle-compile'
import { lifecycleCompiledName, type LifecycleCompositionElement, type LifecycleElements, type LifecycleFsmElement } from '../src/platform/semantic/lifecycle-elements'
import { foldMerge } from '../src/platform/semantic/lifecycle-lint'
import { analyzeCompiled, importCrossModel, importFixture, LEGACY_LIFECYCLE_FIXTURES, omit, readLegacyFixture } from './support/lifecycle-elements'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（F-04a，docs/plan/phase-1.md）：
// - (2) 以 `key` 為名稱編譯，四份 fixture 編譯回原本的 Config，canonical JSON 逐字相同（D323、D310）。
// - (4) 以 ID 衍生的名稱和以 `key` 為名稱編譯，可達狀態數、可用事件表、案例數、每一條 assertion 的結果、`define()` 診斷、整合層 lint
//   標出的項目（都對回元素之後比較）相同；任意改 `key` 不改變 ID 名稱的任何輸出（D337）。同樣長度的見證路徑可以不同（D337），
//   所以比較的是 compact 之前的案例數和每個效果案例的最後事件、長度、Then，不是路徑本身；compact 之後的數字只在四份 fixture 上
//   比對；有行為 error 的模型只比「無效」這個判定（D351）。
// - 結束條件 3 的數字（D337 之後照案例數比對）：slice A 最終模型依事件效果 52 個案例、加上 compact 40 個、全部可達邊加上 compact 160 個。
// - fold 鏈的正規化（11 §7.2〔推得：D343、D344〕）和 D301 現有的做法（`lintLifecycle` 的 `foldMerge`）相同。

describe('key 名稱模式：四份 fixture 編譯回原本的 Config（F-04a (2)）', () => {
	for (const name of LEGACY_LIFECYCLE_FIXTURES) {
		it(name, () => {
			const legacy = readLegacyFixture(name)
			const compiled = compileLifecycle(importFixture(name), 'key')
			expect(canonicalJsonStringify(compiled.config)).toBe(canonicalJsonStringify(legacy.model))
			// 外殼（事件的用語和旗標、狀態的敘述和過渡步驟、fold）也照原樣回來：給現有分析的 `data` 和舊格式相同。
			expect(canonicalJsonStringify(omit(compiled.data, ['model']))).toBe(canonicalJsonStringify(omit(legacy, ['model'])))
		})
	}
})

describe('兩種名稱的分析結果相同（F-04a (4)、D337）', () => {
	for (const name of LEGACY_LIFECYCLE_FIXTURES) {
		it(name, () => {
			const elements = importFixture(name)
			// 見證路徑本身不比（D337）；fixture 上連 compact 之後的案例數也相同。
			const byKey = omit(analyzeCompiled(compileLifecycle(elements, 'key')), ['paths'])
			const byId = omit(analyzeCompiled(compileLifecycle(elements, 'id')), ['paths'])
			expect(byId).toEqual(byKey)
		})
	}

	it('試作最大的模型（cross，可達狀態 372）：compact 之前的案例數和每個效果案例相同（D351）', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
		const elements = importCrossModel()
		const keyResult = analyzeCompiled(compileLifecycle(elements, 'key'))
		const idResult = analyzeCompiled(compileLifecycle(elements, 'id'))
		expect(keyResult.valid && keyResult.reachable).toBe('372')
		// 依事件效果 217 個案例；全部可達邊超過 1000 個案例的上限（截斷，D250）。compact 之後的數字照 D351 不比（這份模型 key 名稱
		// 180 個、ID 名稱 179 個：等長的最短路徑選到哪一條由名稱順序決定，能併掉的前綴案例數量就不同）。
		expect(keyResult.valid && keyResult.cases).toEqual({ effects: 217, global: 'truncated' })
		expect(omit(idResult, ['paths', 'compactCases'])).toEqual(omit(keyResult, ['paths', 'compactCases']))
	})

	it('slice A 最終模型：52／40／160 個案例，13 條 assertion 都通過，沒有 define() 診斷（結束條件 3）', () => {
		const result = analyzeCompiled(compileLifecycle(importFixture('slice-a-final'), 'id'))
		expect(result.valid).toBe(true)
		if (!result.valid) return
		expect(result.cases.effects).toBe(52)
		expect(result.compactCases).toEqual({ effects: 40, global: 160 })
		expect(result.reachable).toBe('52')
		expect(Object.values(result.assertions)).toHaveLength(13)
		expect(new Set(Object.values(result.assertions))).toEqual(new Set(['pass']))
		expect(result.diagnostics).toEqual([])
	})

	it('D219 之前的變體 escapeHatch FAIL、D218 之前的變體有 dead end：對回元素之後兩種名稱相同', () => {
		const pre219 = importFixture('slice-a-pre-d219')
		const escape = Object.values(pre219.machines[pre219.root]!.assertions!).find(item => item.key === 'escapeHatch')!
		const escapeId = Object.entries(pre219.machines[pre219.root]!.assertions!).find(([, item]) => item === escape)![0]
		for (const naming of ['id', 'key'] as const) {
			const result = analyzeCompiled(compileLifecycle(pre219, naming))
			expect(result.valid && result.assertions[escapeId]).toBe('fail')
		}
		// D218 之前的變體：claim 的 claimed 是 dead end。define() 對每個宣告各自檢查，快照是 claim 這台 FSM 自己的快照，
		// 位置和快照都對回元素（不是編譯名稱）。
		const elements = importFixture('slice-a-pre-d218')
		const claim = Object.entries(elements.machines).find(([, machine]) => machine.key === 'claim')!
		const claimed = Object.entries((claim[1] as LifecycleFsmElement).states).find(([, state]) => state.key === 'claimed')![0]
		for (const naming of ['id', 'key'] as const) {
			const pre218 = analyzeCompiled(compileLifecycle(elements, naming))
			expect(pre218.diagnostics).toEqual([{ code: 'DEAD_END_STATE', severity: 'warning', location: { pointer: `/machines/${claim[0]}`, element: claim[0], machine: claim[0] }, message: 'Reachable non-final snapshot has no enabled event.', snapshot: `=${claimed}` }])
		}
	})

	it('空的狀態機：兩種名稱都標出 empty_state_machine', () => {
		for (const naming of ['id', 'key'] as const) {
			const result = analyzeCompiled(compileLifecycle(importFixture('slice-c-forced-empty'), naming))
			expect(result.lintItems.map(item => item.code)).toContain('lifecycle.empty_state_machine')
		}
	})
})

/** 把每個元素的 `key` 換成另一個（保持各範圍內不重複）。 */
function renameAllKeys(elements: LifecycleElements, rename: (key: string, id: string) => string): LifecycleElements {
	const copy = structuredClone(elements) as { machines: Record<string, Record<string, unknown>> }
	for (const [machineId, machine] of Object.entries(copy.machines)) {
		machine.key = rename(machine.key as string, machineId)
		for (const field of ['states', 'members', 'events', 'signals', 'observables', 'assertions']) {
			for (const [id, element] of Object.entries((machine[field] ?? {}) as Record<string, { key: string }>)) element.key = rename(element.key, id)
		}
	}
	return copy as unknown as LifecycleElements
}

describe('改 key 不改變 ID 名稱的任何輸出（F-04a (4)、D337）', () => {
	for (const name of LEGACY_LIFECYCLE_FIXTURES) {
		it(name, () => {
			const elements = importFixture(name)
			// 每個 key 換成不重複的新名稱，順序也和原本的字母順序不同。
			let counter = 0
			const renamed = renameAllKeys(elements, key => `z${String(9999 - counter++)}${key.length}`)
			const before = compileLifecycle(elements, 'id')
			const after = compileLifecycle(renamed, 'id')
			expect(JSON.stringify(after.config)).toBe(JSON.stringify(before.config))
			expect(JSON.stringify(after.data)).toBe(JSON.stringify(before.data))
			// 衍生路徑（編譯名稱）也逐條相同；訊息裡的名稱換成新的 key 以外，其他分析相同。
			const left = analyzeCompiled(before)
			const right = analyzeCompiled(after)
			expect(right.valid && right.paths).toEqual(left.valid && left.paths)
			expect({ ...right, diagnostics: right.diagnostics.map(item => ({ ...item, message: '' })) }).toEqual({ ...left, diagnostics: left.diagnostics.map(item => ({ ...item, message: '' })) })
		})
	}

	it('key 名稱模式下，同一個改名會換掉 slice A 的見證路徑（D337 選 ID 名稱的理由）', () => {
		const elements = importFixture('slice-a-final')
		const target = Object.entries(elements.machines[elements.root]!.events).find(([, event]) => event.key === 'targetAdvancedConflict')![0]
		const renamed = renameAllKeys(elements, (key, id) => id === target ? 'aTargetAdvancedConflict' : key)
		const byKey = (doc: LifecycleElements) => {
			const compiled = compileLifecycle(doc, 'key')
			const result = analyzeCompiled(compiled)
			const root = compiled.resolve('machine', undefined, compiled.data.model.id as string)!
			return result.valid ? result.paths.map(path => path.map(event => compiled.resolve('event', root, event)).join(' ')) : []
		}
		const before = new Set(byKey(elements))
		const after = byKey(renamed)
		expect(after.filter(path => !before.has(path)).length).toBeGreaterThan(0)
	})
})

describe('fold 鏈的正規化（11 §7.2〔推得：D343、D344〕、D301）', () => {
	const withFold = (merge: Record<string, string>) => {
		const elements = importFixture('slice-a-final')
		const root = elements.machines[elements.root] as LifecycleCompositionElement
		const fsm = elements.machines[root.members[elements.fold!.member![0]!]!.machine] as LifecycleFsmElement
		const ids = Object.fromEntries(Object.entries(fsm.states).map(([id, state]) => [state.key, id]))
		const doc = { ...elements, fold: { member: elements.fold!.member!, merge: Object.fromEntries(Object.entries(merge).map(([fine, coarse]) => [ids[fine]!, ids[coarse]!])) } }
		return { doc, ids }
	}

	it('鏈遞移合併並列出鏈；和 lintLifecycle 的 foldMerge（D301）一致', () => {
		const { doc, ids } = withFold({ abandonedPendingOutcome: 'abandoned', abandoned: 'merged' })
		for (const naming of ['id', 'key'] as const) {
			const compiled = compileLifecycle(doc, naming)
			expect(compiled.fold?.merge).toEqual(new Map([[ids.abandonedPendingOutcome, ids.merged], [ids.abandoned, ids.merged]]))
			expect(compiled.foldChains).toEqual([{ fine: ids.abandonedPendingOutcome, via: [ids.abandonedPendingOutcome, ids.abandoned, ids.merged], cycle: false }])
			const legacy = foldMerge(compiled.data)
			const fsmId = compiled.elements.get(ids.abandoned!)!.owner
			const back = (name: string) => compiled.resolve('state', fsmId, name)
			expect(new Map([...legacy.resolved!].map(([fine, coarse]) => [back(fine), back(coarse)]))).toEqual(compiled.fold!.merge)
			expect(legacy.chains.map(chain => ({ ...chain, fine: back(chain.fine), via: chain.via.map(back) }))).toEqual(compiled.foldChains)
		}
	})

	it('循環時沒有正規化的分割，只回報鏈（D301）', () => {
		const { doc, ids } = withFold({ abandoned: 'merged', merged: 'abandoned' })
		const compiled = compileLifecycle(doc, 'id')
		expect(compiled.fold).toBeUndefined()
		expect(compiled.foldChains.every(chain => chain.cycle)).toBe(true)
		expect(compiled.foldChains.map(chain => chain.fine).sort()).toEqual([ids.abandoned, ids.merged].sort())
		expect(foldMerge(compiled.data).resolved).toBeUndefined()
	})

	it('平坦的 fold 原樣成為分割，沒有鏈', () => {
		const elements = importFixture('slice-a-final')
		const compiled = compileLifecycle(elements, 'id')
		expect(compiled.foldChains).toEqual([])
		expect(compiled.fold?.merge).toEqual(new Map(Object.entries(elements.fold!.merge)))
		expect(compiled.fold?.member).toEqual(elements.fold!.member)
	})
})

describe('對回元素', () => {
	it('ID 名稱就是 x 加上 ID 去掉連字號（D337）', () => {
		const elements = importFixture('slice-c-forced-empty')
		const compiled = compileLifecycle(elements, 'id')
		expect(compiled.config.id).toBe(lifecycleCompiledName(elements.root))
		expect(compiled.config.id).toMatch(/^x[0-9a-f]{32}$/u)
	})

	it('Config 路徑、data 的 pointer、訊息都對回元素格式', () => {
		const elements = importFixture('slice-a-final')
		const compiled = compileLifecycle(elements, 'id')
		const root = elements.machines[elements.root] as LifecycleCompositionElement
		const [memberId, member] = Object.entries(root.members).find(([, item]) => item.key === 'merge')!
		const fsm = elements.machines[member.machine] as LifecycleFsmElement
		const [stateId] = Object.entries(fsm.states).find(([, state]) => state.key === 'fetching')!
		const [eventId] = Object.entries(fsm.events).find(([, event]) => event.key === 'fetched')!
		const config = ['defs', compiled.nameOf(member.machine), 'states', compiled.nameOf(stateId), 'on', compiled.nameOf(eventId)]
		expect(compiled.locateConfigPath(config)).toEqual({ pointer: `/machines/${member.machine}/states/${stateId}/on/${eventId}`, element: eventId, machine: member.machine })
		expect(compiled.locateDataPointer(`/states/${compiled.nameOf(memberId)}=${compiled.nameOf(stateId)}`)).toEqual({ pointer: `/machines/${member.machine}/states/${stateId}`, element: stateId, member: [memberId] })
		expect(compiled.message(`Event "${compiled.nameOf(eventId)}" is never enabled.`)).toBe('Event "fetched" is never enabled.')
		const [assertionId] = Object.entries(root.assertions!).find(([, item]) => item.key === 'escapeHatch')!
		expect(compiled.locateConfigPath(['assertions', compiled.nameOf(assertionId), 'assert', 'of', '0'])).toEqual({ pointer: `/machines/${elements.root}/assertions/${assertionId}/assert/of/0`, element: assertionId, machine: elements.root })
	})
})

describe('狀態的 title（11 §7.2〔共識：D437〕）', () => {
	it('編譯時和敘述一起帶到 data.states', () => {
		const elements = importFixture('slice-a-final')
		const root = elements.machines[elements.root] as LifecycleCompositionElement
		const fsm = elements.machines[root.members[elements.fold!.member![0]!]!.machine] as LifecycleFsmElement
		const [stateId, state] = Object.entries(fsm.states)[0]!
		const machineId = root.members[elements.fold!.member![0]!]!.machine
		const doc = { ...elements, machines: { ...elements.machines, [machineId]: { ...fsm, states: { ...fsm.states, [stateId]: { ...state, title: '短名稱' } } } } }
		const compiled = compileLifecycle(doc, 'key')
		const entries = Object.values(compiled.data.states ?? {})
		expect(entries.filter(entry => entry.title === '短名稱')).toHaveLength(1)
		expect(Object.values(compileLifecycle(elements, 'key').data.states ?? {}).some(entry => entry.title !== undefined)).toBe(false)
	})
})
