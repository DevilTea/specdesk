import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import { DerivedIndex, type IndexedResource } from '../src/platform/derived-index/index'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { checkDecisionTable } from '../src/platform/semantic/decision-table-check'
import { checkLifecycle } from '../src/platform/semantic/lifecycle-check'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { localTableData } from './support/decision-tables'
import { elementsOf, lifecycleIds } from './support/lifecycle-elements'

// 覆蓋計算的快取（P1-15 review）：追溯矩陣和 `readiness` 反覆在同一份索引上算覆蓋，不重跑決策表的檢查器和 Lifecycle 的檢查；
// Lifecycle 超過 `lifecycle-check.ts`、`derived-paths.ts` 的 64 份快取時，新的索引（內容相同）也不必重算每一份 Lifecycle。
// 呼叫次數用模組 mock 計算（照原本的實作執行）。

vi.mock('../src/platform/semantic/lifecycle-check', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../src/platform/semantic/lifecycle-check')>()
	return { ...actual, checkLifecycle: vi.fn(actual.checkLifecycle) }
})
vi.mock('../src/platform/semantic/decision-table-check', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../src/platform/semantic/decision-table-check')>()
	return { ...actual, checkDecisionTable: vi.fn(actual.checkDecisionTable) }
})

const LIFECYCLES = 70
const id = (n: number) => `019a0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
/** 決策表的內容建一次：每次建的元素 ID 不同，內容就不同（W-03g1 起覆蓋的結果帶定義的 ID，例如邊界覆蓋）。 */
const TABLE = localTableData(createUuidV7Generator())

/** 70 份不同的 Lifecycle（元素 ID 不同，編譯出的 Config 和 digest 也不同），每份一條 invariant Rule；另外一條帶決策表的 Rule。 */
function resources(): IndexedResource[] {
	const list: IndexedResource[] = []
	const feature = id(3000)
	const rule = (n: number, data: Record<string, unknown>): IndexedResource => ({ kind: 'rule', id: id(n), deleted: false, data: { parent: feature, rank: 'a2', ...data } as never, file: `semantic/rules/${id(n)}.json` })
	for (let n = 1; n <= LIFECYCLES; n++) {
		const model = { kind: 'fsm', id: `door${n}`, initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } }
		const data = elementsOf({ subject: { title: `門 ${n}`, summary: '開關' }, model }, n)
		list.push({ kind: 'lifecycle', id: id(n), deleted: false, data: data as never, file: `semantic/lifecycles/${id(n)}.json` })
		list.push(rule(1000 + n, { statement: [{ text: '門 ' }, { number: String(n) }, { text: ' 開著' }], anchors: [{ lifecycleId: id(n), kind: 'invariant', state: lifecycleIds(data).state('opened').state }] }))
	}
	// 決策表（W-03e 的格式）：只讀同一條 Rule 的 Predicate、沒有缺口和矛盾，通過檢查器。
	list.push(rule(2000, { statement: [{ text: '角色' }], expression: TABLE.expression, decisionTable: TABLE.decisionTable }))
	list.push({ kind: 'feature', id: feature, deleted: false, data: { title: '門', summary: '很多門', rank: 'a0' }, file: `semantic/features/${feature}.json` })
	return list
}
const indexOf = () => new DerivedIndex({ nodes: [], references: [], resources: resources(), diagnostics: [], config: PRODUCT_WORKSPACE_INDEX })

beforeEach(() => {
	clearCoverageCaches()
	vi.mocked(checkLifecycle).mockClear()
	vi.mocked(checkDecisionTable).mockClear()
})

describe('coverage caching (P1-15 review)', () => {
	it('reuses the decision table checks and Lifecycle results of an index on the next call', async () => {
		const index = indexOf()
		const first = await computeCoverage(index)
		expect(first.summary).toEqual({ counted: LIFECYCLES + 1, covered: LIFECYCLES + 1, gaps: 0, byLevel: { structure: LIFECYCLES, examples: 0, sampled: 0, bounded: 0, proved: 1 }, normalization: { counted: LIFECYCLES + 1, structured: LIFECYCLES + 1, notNeeded: 0, hints: LIFECYCLES }, exampleTargets: { counts: { not_hit: 4, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }, textOnly: LIFECYCLES }, operationOutcomes: { operations: 0, counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }, gaps: 0 } })
		const lifecycleChecks = vi.mocked(checkLifecycle).mock.calls.length
		expect(lifecycleChecks).toBeGreaterThanOrEqual(LIFECYCLES)
		expect(vi.mocked(checkDecisionTable).mock.calls.length).toBe(1)
		expect(await computeCoverage(index)).toEqual(first)
		expect(vi.mocked(checkLifecycle).mock.calls.length).toBe(lifecycleChecks)
		expect(vi.mocked(checkDecisionTable).mock.calls.length).toBe(1)
	})

	it('does not check more than 64 unchanged Lifecycles again for a new index of the same content', async () => {
		const first = await computeCoverage(indexOf())
		const lifecycleChecks = vi.mocked(checkLifecycle).mock.calls.length
		expect(await computeCoverage(indexOf())).toEqual(first)
		expect(vi.mocked(checkLifecycle).mock.calls.length).toBe(lifecycleChecks)
	})
})
