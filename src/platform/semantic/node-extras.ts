/**
 * 節點的讀取另外附上、要整份衍生索引才算得出來的內容（24 §1 結構化內容「讀取」那一條〔推得：D250、D425〕）。Workbench 的節點檢視
 * （`semantic-views.ts`，Git 物件上的索引）和 MCP 的 `get_semantic_node`（`semantic.ts`，變更集 worktree 上的索引）用同一份：
 *
 * - **名詞被誰引用**（{@link nounReferences}）：局部關聯圖一層裡指向它的邊（連到它的欄位、enum 值的也算，`local-relations.ts`），依引用它的
 *   節點合起來。
 * - **Scenario 的邊界和建議的例子列**（{@link scenarioBoundaries}）：這個 Scenario 示範的（覆蓋的 `scenarios` 欄有它）或例子列求值時算到的
 *   （`workspaceExampleAnalyses` 的 `reached`）每條 Rule，附上那條 Rule 的邊界覆蓋和沒涵蓋的邊界（`example.boundary_uncovered`，帶建議的
 *   例子列）。邊界覆蓋是 Rule 的：算的是整個 Workspace 裡算到那條 Rule 的例子列，不只這個 Scenario 的；建議的例子列和追溯矩陣、Workbench 的
 *   Rule 檢視同一份覆蓋（D84「同一份計算」），整份覆蓋共用一份抽樣預算，用完之後的邊界標 `suggestionsSkipped`。只是把已經有的計算讀出來，
 *   不新增診斷〔推得：D265、D328、D347〕。
 */
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import type { RuleBoundaryCoverage } from './boundary-coverage'
import { workspaceExampleAnalyses, type CoverageReport } from './coverage'
import { FragmentDisplay } from './fragment-display'
import { indexSemanticSource, indexWorld } from './index-contributors'
import { localRelations, MAX_RELATION_LIMIT, type RelationNode } from './local-relations'
import { coverageFindingView, type RuleCoverageFindingView } from './rule-examples-view'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/** 沒涵蓋的邊界的診斷碼（`coverage.ts` 的 `boundaryFinding`）。 */
const BOUNDARY_UNCOVERED_CODE = 'example.boundary_uncovered'

/** 引用一個名詞（或它的欄位、enum 值）的節點：`relations` 是用哪些引用，`elements` 是引用到它裡面的哪些元素。 */
export type NounReference = Readonly<{ id: string; kind: string; deleted: boolean; title: string; relations: readonly string[]; elements?: readonly Readonly<{ id: string; kind: string }>[] }>

/** 名詞被誰引用，依種類、ID 排序。`truncated` 是名詞的局部關聯圖（包括往外的邊）超過上限被截斷，引用的節點可能沒有列完。 */
export type NounReferences = Readonly<{ nodes: readonly NounReference[]; truncated: boolean }>

/** Scenario 附上的一條 Rule 的邊界覆蓋。 */
export type ScenarioBoundary = Readonly<{
	/** Rule 的 ID 和 statement 的顯示字串。 */
	rule: Readonly<{ id: string; statement: string }>
	/** 為什麼列這條 Rule：`demonstrates` 是這個 Scenario 示範它（覆蓋的 `scenarios` 欄有這個 Scenario），`examples` 是例子列求值時算到它。 */
	via: readonly ('demonstrates' | 'examples')[]
	/** 這條 Rule 的邊界覆蓋（整個 Workspace 算到它的例子列）。 */
	boundaries: RuleBoundaryCoverage
	/** 沒涵蓋的邊界（`example.boundary_uncovered`，資訊），每一筆帶建議的例子列（名詞的 `key` 和標題）。 */
	findings: readonly RuleCoverageFindingView[]
}>

function titleOf(resource: IndexedResource | undefined): string {
	if (!resource) return ''
	const holder = resource.kind === LIFECYCLE_RESOURCE_KIND ? resource.data.subject : resource.data
	if (typeof holder !== 'object' || holder === null || Array.isArray(holder)) return ''
	const { title, name } = holder as Readonly<{ title?: unknown; name?: unknown }>
	return typeof title === 'string' ? title : typeof name === 'string' ? name : ''
}

function firstResources(index: DerivedIndex): Map<string, IndexedResource> {
	const resources = new Map<string, IndexedResource>()
	for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource)
	return resources
}

/** 節點的顯示名稱：Rule 是 statement 的顯示字串，其他資源是標題，asset 是名稱；找不到時是空字串。 */
export async function nodeTitles(index: DerivedIndex, nodes: readonly Readonly<{ id: string; kind: string }>[]): Promise<(node: Readonly<{ id: string; kind: string }>) => string> {
	const resources = firstResources(index)
	const display = new FragmentDisplay(indexSemanticSource(index), [])
	await display.load(nodes.flatMap(node => node.kind === 'rule' ? [resources.get(node.id)?.data.statement] : []))
	return (node) => {
		const resource = resources.get(node.id)
		if (node.kind === 'rule') return resource ? display.show(resource.data.statement).text : ''
		if (resource) return titleOf(resource)
		const asset = index.assets.get(node.id)
		return typeof asset?.data.name === 'string' ? asset.data.name : ''
	}
}

/** 名詞被誰引用（見檔頭）。 */
export async function nounReferences(index: DerivedIndex, id: string): Promise<NounReferences> {
	const found = localRelations(index, id, { depth: 1, limit: MAX_RELATION_LIMIT })
	if (!found) return { nodes: [], truncated: false }
	const title = await nodeTitles(index, found.nodes)
	const nodes = found.nodes.flatMap((node: RelationNode): NounReference[] => {
		const edges = found.edges.filter(edge => edge.to === id && edge.from === node.id)
		if (edges.length === 0) return []
		const elements = new Map(edges.flatMap(edge => edge.element ? [[edge.element.id, edge.element] as const] : []))
		return [{ id: node.id, kind: node.kind, deleted: node.deleted, title: title(node), relations: [...new Set(edges.map(edge => edge.relation))].sort(), ...(elements.size > 0 ? { elements: [...elements.values()] } : {}) }]
	})
	return { nodes, truncated: found.truncated }
}

/**
 * Scenario 的邊界和建議的例子列（見檔頭）。`report` 是這份索引的覆蓋（邊界覆蓋和建議列不看 Decision，帶不帶留言串的 Decision 都一樣）。照覆蓋的
 * 列的順序（索引的順序）；沒有門檻也沒有值域端點的 Rule、實際上已刪除的 Rule（覆蓋沒有它的列）不列。
 */
export async function scenarioBoundaries(index: DerivedIndex, report: CoverageReport, scenarioId: string): Promise<readonly ScenarioBoundary[]> {
	const reached = (await workspaceExampleAnalyses(index)).get(scenarioId)?.reached ?? new Set<string>()
	const picked = report.rows.flatMap((row) => {
		if (!row.boundaries) return []
		const via = [
			...(row.scenarios.some(cell => cell.scenarioId === scenarioId) ? ['demonstrates' as const] : []),
			...(reached.has(row.nodeId) ? ['examples' as const] : []),
		]
		return via.length > 0 ? [{ row, boundaries: row.boundaries, via }] : []
	})
	if (picked.length === 0) return []
	const world = indexWorld(index)
	const title = await nodeTitles(index, picked.map(item => ({ id: item.row.nodeId, kind: 'rule' })))
	return picked.map(({ row, boundaries, via }) => ({
		rule: { id: row.nodeId, statement: title({ id: row.nodeId, kind: 'rule' }) },
		via,
		boundaries,
		findings: report.findings.filter(finding => finding.nodeId === row.nodeId && finding.code === BOUNDARY_UNCOVERED_CODE).map(finding => coverageFindingView(world, finding)),
	}))
}
