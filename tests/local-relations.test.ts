import { describe, expect, it } from 'vitest'

import type { DerivedIndex, IndexedReference } from '../src/platform/derived-index/index'
import { DEFAULT_RELATION_LIMIT, localRelations, MAX_RELATION_DEPTH, MAX_RELATION_LIMIT } from '../src/platform/semantic/local-relations'

// 驗收依據（W-03i1、P1-26；11 §6，D142）：局部關聯圖以一個節點為中心一到兩層，和 Impact 共用衍生索引。這個檔案用手排的索引測圖本身的規則
// （方向、內嵌元素、斷掉的引用、已刪除的節點、上限、決定性）；從 Git 讀出真的索引、經過 HTTP 的那一段在
// platform-projects-semantic-views.test.ts。

type Ref = Readonly<{ from: string; to: string; relation: string; category?: IndexedReference['category'] }>
type Stub = Readonly<{
	resources: Readonly<Record<string, Readonly<{ kind: string; deleted?: boolean }>>>
	/** 內嵌元素 → 持有它的資源。 */
	elements?: Readonly<Record<string, Readonly<{ kind: string; holder: string }>>>
	references: readonly Ref[]
}>

/** 只有 `localRelations` 會用到的那幾個讀取。 */
function indexOf(stub: Stub): DerivedIndex {
	const references = stub.references.map(reference => ({ source: { id: reference.from, kind: stub.resources[reference.from]!.kind, deleted: stub.resources[reference.from]!.deleted === true }, relation: reference.relation, category: reference.category ?? 'relation', target: reference.to }))
	const elements = new Map(Object.entries(stub.elements ?? {}).map(([id, element]) => [id, [{ id, kind: element.kind, holder: { id: element.holder, kind: stub.resources[element.holder]!.kind } }]]))
	return {
		elements,
		resolve: (id: string) => stub.resources[id] ? [{ id, kind: stub.resources[id].kind, deleted: stub.resources[id].deleted === true }] : [],
		referencesFrom: (id: string) => references.filter(reference => reference.source.id === id),
		referencesTo: (id: string) => references.filter(reference => reference.target === id),
		elementsIn: (id: string) => [...elements.values()].flat().filter(element => element.holder.id === id),
	} as unknown as DerivedIndex
}

const shape = (graph: ReturnType<typeof localRelations>) => ({
	nodes: graph!.nodes.map(node => `${node.id}@${node.distance}`),
	edges: graph!.edges.map(edge => `${edge.from}-${edge.relation}->${edge.to}${edge.element ? `#${edge.element.id}` : ''}`),
})

describe('the local relation graph (W-03i1, D142)', () => {
	const CHAIN: Stub = {
		resources: { story: { kind: 'story' }, feature: { kind: 'feature' }, rule: { kind: 'rule' }, scenario: { kind: 'scenario' }, far: { kind: 'feature' } },
		references: [
			{ from: 'story', to: 'feature', relation: 'motivates' },
			{ from: 'rule', to: 'feature', relation: 'parent', category: 'structural' },
			{ from: 'scenario', to: 'rule', relation: 'demonstrates' },
			{ from: 'far', to: 'scenario', relation: 'derivedFrom' },
		],
	}

	it('lists both directions around the centre, one hop by default and two at most', () => {
		const near = localRelations(indexOf(CHAIN), 'rule')
		expect(near).toMatchObject({ center: 'rule', depth: 1, truncated: false })
		expect(shape(near)).toEqual({ nodes: ['rule@0', 'feature@1', 'scenario@1'], edges: ['rule-parent->feature', 'scenario-demonstrates->rule'] })
		// 兩層：第一層節點自己的引用也畫；`derivedFrom` 和 `parent` 不篩掉（這裡不是 Impact）。
		expect(shape(localRelations(indexOf(CHAIN), 'rule', { depth: 2 }))).toEqual({
			nodes: ['rule@0', 'feature@1', 'scenario@1', 'far@2', 'story@2'],
			edges: ['far-derivedFrom->scenario', 'rule-parent->feature', 'scenario-demonstrates->rule', 'story-motivates->feature'],
		})
		// 超過上限的深度壓回兩層；不到一層的當一層。
		expect(localRelations(indexOf(CHAIN), 'rule', { depth: 9 })!.depth).toBe(MAX_RELATION_DEPTH)
		expect(localRelations(indexOf(CHAIN), 'rule', { depth: 0 })!.depth).toBe(1)
		expect(localRelations(indexOf(CHAIN), 'story', { depth: 2 })!.nodes.map(node => node.id)).toEqual(['story', 'feature', 'rule'])
	})

	it('answers nothing for a centre that is not a resource in the index', () => {
		expect(localRelations(indexOf(CHAIN), 'nowhere')).toBeUndefined()
		// 內嵌元素不是節點：圖的粒度是資源。
		expect(localRelations(indexOf({ resources: { rule: { kind: 'rule' } }, elements: { formula: { kind: 'formula', holder: 'rule' } }, references: [] }), 'formula')).toBeUndefined()
	})

	it('draws a reference to an embedded element as an edge to the resource that holds it, and leaves out a resource referring to itself', () => {
		const stub: Stub = {
			resources: { rule: { kind: 'rule' }, other: { kind: 'rule' }, scenario: { kind: 'scenario' } },
			elements: { output: { kind: 'decisionTableOutput', holder: 'rule' }, formula: { kind: 'formula', holder: 'rule' } },
			references: [
				{ from: 'scenario', to: 'output', relation: 'examples.output', category: 'structural' },
				{ from: 'other', to: 'formula', relation: 'formula.ref', category: 'structural' },
				// Rule 自己的公式互相引用：不是資源之間的關聯。
				{ from: 'rule', to: 'formula', relation: 'formula.ref', category: 'structural' },
			],
		}
		// 從持有元素的資源看，和從引用它的資源看，是同一條邊。
		const held = ['other-formula.ref->rule#formula', 'scenario-examples.output->rule#output']
		expect(shape(localRelations(indexOf(stub), 'rule'))).toEqual({ nodes: ['rule@0', 'other@1', 'scenario@1'], edges: held })
		expect(localRelations(indexOf(stub), 'scenario')!.edges).toEqual([{ from: 'scenario', to: 'rule', relation: 'examples.output', category: 'structural', element: { id: 'output', kind: 'decisionTableOutput' } }])
		expect(shape(localRelations(indexOf(stub), 'scenario', { depth: 2 })).edges).toEqual(held)
	})

	it('keeps a broken reference and a soft-deleted node visible (D58, D110)', () => {
		const stub: Stub = {
			resources: { rule: { kind: 'rule' }, gone: { kind: 'scenario', deleted: true }, beyond: { kind: 'feature' } },
			references: [
				{ from: 'rule', to: 'nowhere', relation: 'constrains' },
				{ from: 'gone', to: 'rule', relation: 'demonstrates' },
				{ from: 'gone', to: 'beyond', relation: 'derivedFrom' },
			],
		}
		const graph = localRelations(indexOf(stub), 'rule', { depth: 2 })!
		expect(graph.nodes).toEqual([
			{ id: 'rule', kind: 'rule', distance: 0, deleted: false },
			{ id: 'nowhere', kind: 'missing', distance: 1, deleted: false, missing: true },
			{ id: 'gone', kind: 'scenario', distance: 1, deleted: true },
			// 已刪除的節點照樣往外走：看得到它原本連到哪裡。
			{ id: 'beyond', kind: 'feature', distance: 2, deleted: false },
		])
		expect(shape(graph).edges).toEqual(['gone-derivedFrom->beyond', 'gone-demonstrates->rule', 'rule-constrains->nowhere'])
	})

	it('stops adding nodes at the limit, says so, and never leaves an edge pointing outside the listed nodes', () => {
		const leaves = Array.from({ length: 300 }, (_, position) => `leaf-${String(position).padStart(3, '0')}`)
		const stub: Stub = {
			resources: { hub: { kind: 'feature' }, ...Object.fromEntries(leaves.map(id => [id, { kind: 'rule' }])) },
			references: leaves.map(id => ({ from: id, to: 'hub', relation: 'parent', category: 'structural' as const })),
		}
		const cut = localRelations(indexOf(stub), 'hub', { limit: 4 })!
		expect(cut.truncated).toBe(true)
		expect(cut.nodes.map(node => node.id)).toEqual(['hub', 'leaf-000', 'leaf-001', 'leaf-002'])
		expect(cut.edges.map(edge => edge.from)).toEqual(['leaf-000', 'leaf-001', 'leaf-002'])
		expect(localRelations(indexOf(stub), 'hub')!.nodes).toHaveLength(DEFAULT_RELATION_LIMIT)
		// 上限本身也有上限。
		expect(localRelations(indexOf(stub), 'hub', { limit: 10_000 })!.nodes).toHaveLength(MAX_RELATION_LIMIT)
		const whole = localRelations(indexOf({ ...stub, resources: Object.fromEntries(Object.entries(stub.resources).slice(0, 4)), references: stub.references.slice(0, 3) }), 'hub', { limit: 4 })!
		expect(whole.truncated).toBe(false)
		expect(whole.nodes).toHaveLength(4)
	})

	it('answers the same graph whatever order the index lists the references in', () => {
		const forward = localRelations(indexOf(CHAIN), 'feature', { depth: 2 })
		const backward = localRelations(indexOf({ ...CHAIN, references: [...CHAIN.references].reverse() }), 'feature', { depth: 2 })
		expect(backward).toEqual(forward)
		// 同一條引用從兩端各看到一次，只算一條邊；第二層節點（Scenario）往外的引用不在。
		expect(shape(forward).edges).toEqual(['rule-parent->feature', 'scenario-demonstrates->rule', 'story-motivates->feature'])
	})
})
