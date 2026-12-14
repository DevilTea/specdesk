import type { Diagnostic } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../../platform/derived-index/index'
import { coverageWithDecisions } from '../../platform/handoff/context'
import type { HandoffSource } from '../../platform/handoff/pinned'
import type { ImpactPolicy } from '../../platform/impact/semantic-diff'
import { resourceDeleted } from '../../platform/semantic/anchors'
import { FragmentDisplay } from '../../platform/semantic/fragment-display'
import { indexSemanticSource } from '../../platform/semantic/index-contributors'
import { localRelations, type LocalRelations, type RelationNode, type RelationOptions } from '../../platform/semantic/local-relations'
import { readSemanticNodeById, semanticOutline, SemanticReadError, type OutlineEntry, type OutlineOptions, type RuleSummary, type SemanticNodeReadOptions, type SemanticNodeView } from '../../platform/semantic/reads'
import { LIFECYCLE_RESOURCE_KIND } from '../../platform/semantic/schema'
import { traceabilityView, type TraceabilityOptions, type TraceabilityView } from '../../platform/semantic/traceability-view'
import type { ProjectActor } from '../../platform/projects/service'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import { createSpecSourceReader, type SpecAt, type SpecSourceOptions } from './spec-source'

/**
 * Workbench 的語意規格畫面（P1-26、W-03i1；11 §6〔共識：D116、D142、D264、D265、D312〕）讀的資料：大綱樹、節點檢視、追溯矩陣、局部關聯圖。
 *
 * - **來源**和交接相同（`spec-source.ts`，D84）：`{ branch }` 是長期分支在服務最近一次 fetch 的位置，`{ changeSetId }` 是開啟中的變更集的 head
 *   （預覽）。內容一律從 Git 物件讀，不拿變更集的鎖；每個回應帶 `source` 和 `gitCommit`，畫面寫得出看的是哪一份。變更集 worktree 上的讀取
 *   （`semantic.ts`，還沒有 commit 的寫入也看得到）照舊，給 MCP 的撰寫流程用〔推得：D84、D142〕。
 * - **誰能讀**：所有成員（D122）；不是成員的人當成找不到專案。專案狀態照讀取的規則（29 §8）。
 * - **唯讀**（D9：規格內容由 Agent 透過 MCP 撰寫，Workbench 不寫）：輸出不帶 `revision`（revision 是寫入時比對用的，這裡的內容來自 Git 物件，
 *   不是可以寫入的 worktree）。
 * - **追溯矩陣**和交接的 `readiness` 用同一份覆蓋（`coverageWithDecisions`，D84「同一份計算」）：留言串裡算數的「接受為驗證依據」和 Lifecycle
 *   的豁免照來源帶進去（D278、D391、D394）。覆蓋缺口擋不擋 G2 的 Workspace 設定（D90）還沒有接，和交接相同，一律不擋。
 * - **局部關聯圖**（`local-relations.ts`）：和 Impact 共用衍生索引，一到兩層，不做全域的圖。
 */

export type SemanticViewAt = SpecAt

type Sourced = Readonly<{ source: HandoffSource; gitCommit: string }>

export type OutlineEntryView = Omit<OutlineEntry, 'revision' | 'rules'> & Readonly<{ rules?: readonly Omit<RuleSummary, 'revision'>[] }>

export type SemanticOutlineView = Sourced & Readonly<{ entries: readonly OutlineEntryView[]; nextCursor?: string; diagnostics: readonly Diagnostic[] }>

export type SemanticNodeSourceView = Sourced & Omit<SemanticNodeView, 'resource' | 'rules'> & Readonly<{
	resource: Omit<SemanticNodeView['resource'], 'revision'>
	rules?: readonly Omit<RuleSummary, 'revision'>[]
}>

export type SemanticTraceabilityView = Sourced & TraceabilityView

export type RelationNodeView = RelationNode & Readonly<{ title: string }>

export type SemanticRelationsView = Sourced & Omit<LocalRelations, 'nodes'> & Readonly<{ nodes: readonly RelationNodeView[] }>

export type SemanticViewService = Readonly<{
	outline(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, options?: OutlineOptions): Promise<SemanticOutlineView>
	node(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, id: string, options?: SemanticNodeReadOptions): Promise<SemanticNodeSourceView>
	traceability(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, options?: TraceabilityOptions): Promise<SemanticTraceabilityView>
	relations(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, id: string, options?: RelationOptions): Promise<SemanticRelationsView>
}>

export type SemanticViewServiceOptions = Omit<SpecSourceOptions, 'workspaceIndex'> & Readonly<{
	/** 衍生索引的設定；預設是產品的設定。 */
	workspaceIndex?: SpecSourceOptions['workspaceIndex']
	/** 節點 digest 的規則（Decision 綁定的 digest）；預設是產品的設定。 */
	impactPolicy?: ImpactPolicy
}>

export type SemanticViewErrorCode = 'semantic.invalid_source' | 'semantic.source_not_found' | 'semantic.source_unavailable'

/** 來源不對、找不到或暫時讀不到。 */
export class SemanticViewError extends Error {
	constructor(readonly code: SemanticViewErrorCode, message: string) {
		super(message)
		this.name = 'SemanticViewError'
	}
}

export const SEMANTIC_VIEW_ERROR_HTTP_STATUS: Readonly<Record<SemanticViewErrorCode, number>> = Object.freeze({
	'semantic.invalid_source': 400,
	'semantic.source_not_found': 404,
	'semantic.source_unavailable': 409,
})

const withoutRevision = <T extends Readonly<{ revision: unknown }>>(value: T): Omit<T, 'revision'> => {
	return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'revision')) as Omit<T, 'revision'>
}

function titleOf(resource: IndexedResource | undefined): string {
	if (!resource) return ''
	const holder = resource.kind === LIFECYCLE_RESOURCE_KIND ? resource.data.subject : resource.data
	if (typeof holder !== 'object' || holder === null || Array.isArray(holder)) return ''
	const { title, name } = holder as Readonly<{ title?: unknown; name?: unknown }>
	return typeof title === 'string' ? title : typeof name === 'string' ? name : ''
}

export function createSemanticViewService(options: SemanticViewServiceOptions): SemanticViewService {
	const policy = options.impactPolicy ?? PRODUCT_IMPACT_POLICY
	const sources = createSpecSourceReader({ ...options, workspaceIndex: options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX }, {
		purpose: 'the specification screens',
		// 代碼逐個寫出來（不用樣板字串拼）：Workbench 文案的守門測試照字面找伺服器會送的代碼。
		fail: (failure, message) => failure === 'invalid_input'
			? new SemanticViewError('semantic.invalid_source', message)
			: failure === 'source_not_found' ? new SemanticViewError('semantic.source_not_found', message) : new SemanticViewError('semantic.source_unavailable', message),
		invalidAt: 'Name the source to read (D84, no default): branch for a long-lived branch, or changeSetId for an open change set.',
		changeSetNotOpen: changeSetId => `No open change set ${JSON.stringify(changeSetId)} in this project; read the long-lived branch it was merged into instead (D84).`,
		notLongLived: (branch, longLived) => `${branch} is not a long-lived branch (${longLived.join(', ')}; D83, D84); the specification screens read a long-lived branch or an open change set.`,
	})

	async function reading<T>(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, use: (index: DerivedIndex, context: Readonly<{ projectId: string; source: HandoffSource; contains: readonly string[] }>) => Promise<T>): Promise<Sourced & T> {
		const projectId = await sources.begin(idOrSlug, actor)
		const source = sources.sourceOf(at)
		// 索引不會變：git session 裡只拿索引，其餘在外面算（留言串的讀取自己拿鎖）。
		const loaded = await sources.read(projectId, source, async ({ index, commit, contains }) => ({ index, commit, contains }))
		return { source, gitCommit: loaded.commit, ...await use(loaded.index, { projectId, source, contains: loaded.contains }) }
	}

	return Object.freeze({
		outline(idOrSlug, actor, at, outlineOptions = {}) {
			return reading(idOrSlug, actor, at, async (index) => {
				const outline = await semanticOutline(indexSemanticSource(index), outlineOptions)
				return {
					entries: outline.entries.map(entry => ({ ...withoutRevision(entry), ...(entry.rules ? { rules: entry.rules.map(withoutRevision) } : {}) })),
					...(outline.nextCursor === undefined ? {} : { nextCursor: outline.nextCursor }),
					diagnostics: outline.diagnostics,
				}
			})
		},

		node(idOrSlug, actor, at, id, nodeOptions = {}) {
			return reading(idOrSlug, actor, at, async (index) => {
				const { view, diagnostics } = await readSemanticNodeById(indexSemanticSource(index), id, { ...nodeOptions, decisionTableColumns: true })
				if (!view) throw new SemanticReadError('semantic.node_not_found', `${id} is not a Story, Feature, Rule, Scenario, noun or Lifecycle in this source.`)
				return {
					...view,
					resource: withoutRevision(view.resource),
					...(view.rules ? { rules: view.rules.map(withoutRevision) } : {}),
					diagnostics: [...view.diagnostics, ...diagnostics.filter(item => !view.diagnostics.includes(item))],
				}
			})
		},

		traceability(idOrSlug, actor, at, traceabilityOptions = {}) {
			return reading(idOrSlug, actor, at, async (index, { projectId, source, contains }) => {
				// Decision 錨定在 Rule（接受為驗證依據）或 Lifecycle（豁免）上：只查實際上沒有刪除的。
				const anchors = new Set<string>()
				const lifecycles = new Set<string>()
				for (const resource of index.resources) {
					if (resource.kind === LIFECYCLE_RESOURCE_KIND) lifecycles.add(resource.id)
					if ((resource.kind === 'rule' || resource.kind === LIFECYCLE_RESOURCE_KIND) && !resourceDeleted(index, resource)) anchors.add(resource.id)
				}
				const threads = anchors.size === 0 ? [] : await sources.threadsOf(projectId, [...anchors].sort(), contains)
				const report = await coverageWithDecisions({ index, policy, source, threads, lifecycles })
				return traceabilityView(index, report, traceabilityOptions)
			})
		},

		relations(idOrSlug, actor, at, id, relationOptions = {}) {
			return reading(idOrSlug, actor, at, async (index) => {
				const found = localRelations(index, id, relationOptions)
				if (!found) throw new SemanticReadError('semantic.node_not_found', `${id} is not a node in this source.`)
				const resources = new Map<string, IndexedResource>()
				for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource)
				const display = new FragmentDisplay(indexSemanticSource(index), [])
				await display.load(found.nodes.flatMap(node => node.kind === 'rule' ? [resources.get(node.id)?.data.statement] : []))
				const title = (node: RelationNode): string => {
					const resource = resources.get(node.id)
					if (node.kind === 'rule') return resource ? display.show(resource.data.statement).text : ''
					if (resource) return titleOf(resource)
					const asset = index.assets.get(node.id)
					return typeof asset?.data.name === 'string' ? asset.data.name : ''
				}
				return { ...found, nodes: found.nodes.map(node => ({ ...node, title: title(node) })) }
			})
		},
	})
}
