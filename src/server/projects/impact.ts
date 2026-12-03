import { computeImpact, type AffectedNode } from '../../platform/impact/impact'
import { semanticDiff, type NodeChange, type NodeChangeStatus } from '../../platform/impact/semantic-diff'
import type { ProjectActor } from '../../platform/projects/service'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ChangeSetComparison, ChangeSetService, ChangeSetView } from './change-sets'

/**
 * 變更集的語意 diff 和 Impact（P1-13；21 §5、24 §1 的 `get_changes(base?)`、`get_impact(refs | base)`；D147、D165、D247）。
 *
 * - **事先知道**（D147）：變更集撰寫期間隨時可以查，MCP（`get_changes`、`get_impact`）和 Workbench 的 HTTP（`semantic-http.ts`）
 *   呼叫同一組函式，回傳同樣的 body。讀的權限和讀變更集相同（所有成員，D122）。
 * - **比較什麼**：變更集的 head 和 base（目標分支同步到的 commit，24 §1「預設比較變更集和目標分支」）；`base` 可以指定專案 clone 裡
 *   的另一個 commit（例如影響確認之後的「自上次確認以來」，D152，P1-14）。兩邊都從 Git 物件讀（`ChangeSetService.compareIndexes`）。
 * - **衝突中的資源**：worktree 裡衝突中的資源是目標分支的版本（D230），還沒解決之前這個變更集對它的修改不在 head 裡，所以不在 diff
 *   和 Impact 裡；回應帶 `conflicts`，提醒解決之後再查一次。
 * - **`refs`**（24 §1 的 `get_impact(refs)`）：改上游之前先查（skill 教 Agent 這麼做，D147）。把這些節點當成被改的節點，列出 head 裡
 *   引用它們的一方；不在 head 裡的 ID 列在 `unknownRefs`。以節點為單位（D247）：要查 Rule 就給 Rule 的 ID。
 */

/** 回應裡的變更集：讀的當下的 base、head 和還沒解決的衝突。 */
export type ImpactChangeSet = Readonly<{ id: string; writeSequence: number; baseCommit: string; headCommit: string; conflicts: ChangeSetView['conflicts'] }>

export type ChangeSetChanges = Readonly<{
	changeSet: ImpactChangeSet
	/** 比較的兩個 commit。 */
	base: string
	head: string
	nodes: readonly NodeChange[]
}>

/** Impact 的出發點：改過的節點（或 `refs` 給的節點，`status: 'given'`）。 */
export type ImpactSource = Readonly<{ id: string; kind: string; embedded: boolean; owner?: string; file: string; status: NodeChangeStatus | 'given' }>

export type ChangeSetImpact = Readonly<{
	changeSet: ImpactChangeSet
	/** 比較的基準；給 `refs` 時沒有比較，是 null。 */
	base: string | null
	head: string
	sources: readonly ImpactSource[]
	affected: readonly AffectedNode[]
	/** `refs` 裡不在 head 的 ID。 */
	unknownRefs: readonly string[]
}>

export type ImpactQuery = Readonly<{ base?: string; refs?: readonly string[] }>

export type ImpactService = Readonly<{
	changes(idOrSlug: string, changeSetId: string, actor: ProjectActor, options?: Readonly<{ base?: string }>): Promise<ChangeSetChanges>
	impact(idOrSlug: string, changeSetId: string, actor: ProjectActor, options?: ImpactQuery): Promise<ChangeSetImpact>
}>

function changeSetOf(comparison: ChangeSetComparison): ImpactChangeSet {
	const { id, writeSequence, baseCommit, headCommit, conflicts } = comparison.changeSet
	return { id, writeSequence, baseCommit, headCommit, conflicts }
}

export function createImpactService(options: Readonly<{ changeSets: () => ChangeSetService }>): ImpactService {
	const compare = (idOrSlug: string, changeSetId: string, actor: ProjectActor, base: string | undefined) =>
		options.changeSets().compareIndexes(idOrSlug, changeSetId, actor, PRODUCT_WORKSPACE_INDEX, base === undefined ? {} : { base })

	return Object.freeze({
		async changes(idOrSlug: string, changeSetId: string, actor: ProjectActor, query: Readonly<{ base?: string }> = {}): Promise<ChangeSetChanges> {
			const comparison = await compare(idOrSlug, changeSetId, actor, query.base)
			const diff = semanticDiff(comparison.base.index, comparison.head.index, PRODUCT_IMPACT_POLICY)
			return { changeSet: changeSetOf(comparison), base: comparison.base.commit, head: comparison.head.commit, nodes: diff.nodes }
		},

		async impact(idOrSlug: string, changeSetId: string, actor: ProjectActor, query: ImpactQuery = {}): Promise<ChangeSetImpact> {
			const comparison = await compare(idOrSlug, changeSetId, actor, query.base)
			const head = comparison.head.index
			const diff = semanticDiff(comparison.base.index, head, PRODUCT_IMPACT_POLICY)
			const changed = new Set(diff.nodes.filter(node => node.affectsReferrers).map(node => node.id))
			if (query.refs !== undefined) {
				const refs = [...new Set(query.refs)]
				const sources = refs.flatMap((id) => {
					const node = head.resolve(id).find(item => !item.embedded) ?? head.resolve(id)[0]
					return node ? [{ id, kind: node.kind, embedded: node.embedded, ...(node.owner === undefined ? {} : { owner: node.owner }), file: node.file, status: 'given' as const }] : []
				})
				return {
					changeSet: changeSetOf(comparison),
					base: null,
					head: comparison.head.commit,
					sources,
					affected: computeImpact(head, sources.map(source => source.id), PRODUCT_IMPACT_POLICY, changed),
					unknownRefs: refs.filter(id => !sources.some(source => source.id === id)),
				}
			}
			const sources = diff.nodes.filter(node => node.affectsReferrers).map(node => ({ id: node.id, kind: node.kind, embedded: node.embedded, ...(node.owner === undefined ? {} : { owner: node.owner }), file: node.file, status: node.status }))
			return {
				changeSet: changeSetOf(comparison),
				base: comparison.base.commit,
				head: comparison.head.commit,
				sources,
				affected: computeImpact(head, changed, PRODUCT_IMPACT_POLICY, changed),
				unknownRefs: [],
			}
		},
	})
}
