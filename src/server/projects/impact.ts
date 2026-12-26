import { computeImpact, type AffectedNode } from '../../platform/impact/impact'
import { ownChangesSince, semanticDiff, type NodeChange, type NodeChangeStatus, type SemanticDiff } from '../../platform/impact/semantic-diff'
import type { ProjectActor } from '../../platform/projects/service'
import { decisionTableBehavior, type DecisionTableBehavior } from '../../platform/semantic/decision-table-impact'
import { lifecycleBehavior, type LifecycleBehavior } from '../../platform/semantic/lifecycle-impact'
import { nodeTitles } from '../../platform/semantic/node-extras'
import { SemanticReadError } from '../../platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ChangeSetComparison, ChangeSetService, ChangeSetView } from './change-sets'

/**
 * 變更集的語意 diff 和 Impact（P1-13；21 §5、24 §1 的 `get_changes(base?)`、`get_impact(refs | base)`；D147、D165、D247）。
 *
 * - **事先知道**（D147）：變更集撰寫期間隨時可以查，MCP（`get_changes`、`get_impact`）和 Workbench 的 HTTP（`semantic-http.ts`）
 *   呼叫同一組函式，回傳同樣的 body。讀的權限和讀變更集相同（所有成員，D122）。
 * - **比較什麼**：變更集的 head 和 base（目標分支同步到的 commit，24 §1「預設比較變更集和目標分支」）；`base` 可以指定專案 clone 裡
 *   的另一個 commit，單純比較兩份內容（包括同步帶進來的目標分支修改）。D152 的「自上次確認以來」不用 `base`，用 `since`（{@link SincePoint}）：
 *   只看這個變更集自己的修改。全部從 Git 物件讀（`ChangeSetService.compareIndexes`）。
 * - **`changed`**（D149「這個變更集也改到它」）：受影響的節點和 base 比有任何差別就算，包括只改 notes 或搬到另一個 Feature（21 §5
 *   〔推得〕）；只有順序（`rank`）改了不算：`rank` 是工具機械地配發的（包括重新配發），不代表作者看過它（21 §5〔共識：D346〕）。
 *   Feature 只搬章或只重排也不算（11 §6〔推得：D460、D477〕）：章和 `rank` 只用來顯示、不算進 digest；Rule 搬到另一個 Feature 是換了所屬、語意變了，章不是。
 * - **衝突中的資源**：worktree 裡衝突中的資源是目標分支的版本（D230），還沒解決之前這個變更集對它的修改不在 head 裡，所以不在 diff
 *   和 Impact 裡；回應帶 `conflicts`，提醒解決之後再查一次。
 * - **`refs`**（24 §1 的 `get_impact(refs)`）：改上游之前先查（skill 教 Agent 這麼做，D147）。把這些節點當成被改的節點，列出 head 裡
 *   引用它們的一方；不在 head 裡的 ID 列在 `unknownRefs`。以節點為單位（D321 之後 Rule 是自己的資源）：要查 Rule 就給 Rule 的 ID。
 *   照最壞情況列：給 Rule 時把它的定義全部當成改了，給 Scenario 時列出它例子表的每一列（D404；`expression-impact.ts`）。
 * - **分頁**（24 §1：考慮上下文大小和分頁）：和語意大綱一樣用 `limit`（預設 {@link DEFAULT_IMPACT_LIMIT}、最多
 *   {@link MAX_IMPACT_LIMIT}）和 `cursor`（上一頁的 `nextCursor`）。`get_changes` 分頁的是 `nodes`，`get_impact` 分頁的是 `affected`，
 *   兩者都依檔案、ID 排序，`cursor` 是最後一筆的 `<檔案>#<ID>`，帶總數（`total`、`totalAffected`）。`get_impact` 的 `sources` 不分頁，
 *   最多列 {@link MAX_IMPACT_LIMIT} 筆，`totalSources` 是總數（完整的清單用 `get_changes` 分頁讀）。每一頁都重新比較，頁與頁之間有寫入時
 *   照新的內容接著列。
 * - **決策表的行為差異**（W-03e，`decision-table-impact.ts`）：和比較的起點比，附在 `decisionTables`，不縮小 `affected`（21 §5〔推得：D243、D326〕）。
 * - **Lifecycle 的行為差異**（P1-24，`lifecycle-impact.ts`）：出發點裡的 Lifecycle 和比較的起點比，附在 `lifecycles`，不縮小 `affected`
 *   （21 §5〔共識：D250〕，D243 第 3 點）。影響確認的讀取（`reviews.ts` 的 `impactConfirmations`）附同一份，由 {@link lifecycleBehaviorOf} 算。
 */

export const DEFAULT_IMPACT_LIMIT = 100
export const MAX_IMPACT_LIMIT = 500

/** 回應裡的變更集：讀的當下的 base、head 和還沒解決的衝突。 */
export type ImpactChangeSet = Readonly<{ id: string; writeSequence: number; baseCommit: string; headCommit: string; conflicts: ChangeSetView['conflicts'] }>

export type ChangeSetChanges = Readonly<{
	changeSet: ImpactChangeSet
	/** 比較的兩個 commit。 */
	base: string
	head: string
	/** 給了 `since` 時：那個時間點的兩個 commit（D152）。 */
	since?: SincePoint
	/** 這一頁的節點，帶顯示名稱（{@link ChangedNode}）。 */
	nodes: readonly ChangedNode[]
	/** 有差別的節點總數。 */
	total: number
	nextCursor?: string
}>

/**
 * `get_changes` 的一筆：語意 diff 的節點加上顯示名稱，讓讀的人不必再用 ID 一個個查（24 §1 的工具輸出是實作細節；判讀記在 handoff §1.2.20）。
 * `title` 是 head 的（`removed` 是 base 的）：Rule 是 statement 的顯示字串，其他資源是標題，Asset 是名稱，例子列沒有自己的標題（空字串）；
 * 例子列另外帶持有它的 Scenario 的標題（`holderTitle`）。
 */
export type ChangedNode = NodeChange & Readonly<{ title: string; holderTitle?: string }>

/** 一頁語意 diff 的節點補上顯示名稱（{@link ChangedNode}）。 */
export async function withTitles(comparison: ChangeSetComparison, nodes: readonly NodeChange[]): Promise<readonly ChangedNode[]> {
	const sideOf = (node: NodeChange) => node.status === 'removed' ? 'base' as const : 'head' as const
	const wanted = (side: 'base' | 'head') => nodes.filter(node => sideOf(node) === side).flatMap(node => [{ id: node.id, kind: node.kind }, ...(node.holder === undefined ? [] : [{ id: node.holder, kind: 'scenario' }])])
	const titles = { base: await nodeTitles(comparison.base.index, wanted('base')), head: await nodeTitles(comparison.head.index, wanted('head')) }
	return nodes.map((node) => {
		const title = titles[sideOf(node)]
		return { ...node, title: title(node), ...(node.holder === undefined ? {} : { holderTitle: title({ id: node.holder, kind: 'scenario' }) }) }
	})
}

/** Impact 的出發點：改過的節點（或 `refs` 給的節點，`status: 'given'`）。 */
export type ImpactSource = Readonly<{ id: string; kind: string; file: string; status: NodeChangeStatus | 'given' }>

export type ChangeSetImpact = Readonly<{
	changeSet: ImpactChangeSet
	/** 比較的基準；給 `refs` 時沒有比較，是 null。 */
	base: string | null
	head: string
	/** 給了 `since` 時：那個時間點的兩個 commit（D152）。 */
	since?: SincePoint
	/** 出發點，最多 {@link MAX_IMPACT_LIMIT} 筆。 */
	sources: readonly ImpactSource[]
	totalSources: number
	/** 這一頁受影響的節點。 */
	affected: readonly AffectedNode[]
	totalAffected: number
	nextCursor?: string
	/** `refs` 裡不在 head 的 ID。 */
	unknownRefs: readonly string[]
	/**
	 * 決策表的行為差異（W-03e；21 §5〔推得：D243、D326〕）：出發點和受影響的 Rule 裡，決策表前後結果不同的輸入區域。只是附加資訊，不縮小
	 * `affected`。給 `refs` 時沒有比較的基準，沒有這個欄位。
	 */
	decisionTables?: DecisionTableBehavior
	/**
	 * Lifecycle 的行為差異（P1-24；21 §5〔共識：D250〕）：出發點裡每一份 Lifecycle 前後的行為相不相同、見證路徑、落在有變化的事件和狀態上的
	 * 錨點、受影響的衍生路徑。只是附加資訊，不縮小 `affected`（D243）。給 `refs` 時沒有比較的基準，沒有這個欄位。
	 */
	lifecycles?: LifecycleBehavior
}>

export type PageQuery = Readonly<{ cursor?: string; limit?: number }>
/**
 * D152 的「上次確認」那個時間點：P1-14 確認時記下的變更集 base 和 head 兩個 commit。給了它就只列出那之後這個變更集自己的修改
 * （`ownChangesSince`），同步帶進來的目標分支修改不算（21 §5〔推得〕）。只給服務內部用（P1-14），MCP 和 HTTP 不提供；和 `base` 不一起用。
 */
export type SincePoint = Readonly<{ base: string; head: string }>
export type ChangesQuery = PageQuery & Readonly<{ base?: string; since?: SincePoint }>
export type ImpactQuery = PageQuery & Readonly<{ base?: string; refs?: readonly string[]; since?: SincePoint }>

export type ImpactService = Readonly<{
	changes(idOrSlug: string, changeSetId: string, actor: ProjectActor, options?: ChangesQuery): Promise<ChangeSetChanges>
	impact(idOrSlug: string, changeSetId: string, actor: ProjectActor, options?: ImpactQuery): Promise<ChangeSetImpact>
}>

function changeSetOf(comparison: ChangeSetComparison): ImpactChangeSet {
	const { id, writeSequence, baseCommit, headCommit, conflicts } = comparison.changeSet
	return { id, writeSequence, baseCommit, headCommit, conflicts }
}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** 依檔案、ID 排好的清單的一頁。`cursor` 不是 `<檔案>#<ID>` 時拒絕（和語意大綱同一個代碼）。 */
function page<Item extends Readonly<{ file: string; id: string }>>(items: readonly Item[], query: PageQuery): Readonly<{ items: readonly Item[]; nextCursor?: string }> {
	const limit = Math.min(Math.max(query.limit ?? DEFAULT_IMPACT_LIMIT, 1), MAX_IMPACT_LIMIT)
	let start = 0
	if (query.cursor !== undefined) {
		const mark = query.cursor.lastIndexOf('#')
		if (mark <= 0 || mark === query.cursor.length - 1) throw new SemanticReadError('semantic.invalid_cursor', 'cursor is the nextCursor of the previous page.')
		const [file, id] = [query.cursor.slice(0, mark), query.cursor.slice(mark + 1)]
		start = items.findIndex(item => (compareCodeUnits(item.file, file) || compareCodeUnits(item.id, id)) > 0)
		if (start < 0) start = items.length
	}
	const chosen = items.slice(start, start + limit)
	return start + limit < items.length ? { items: chosen, nextCursor: `${chosen.at(-1)!.file}#${chosen.at(-1)!.id}` } : { items: chosen }
}

/**
 * 要列出的 diff：一般是 base 和 head 之間；給 `since` 時是那個時間點以來這個變更集自己的修改（D152）。`since` 不列還沒解決的衝突資源
 * ：worktree 裡是目標分支的版本（D230），看起來像這個變更集改了它，其實是還沒決定。回應的 `changeSet.conflicts`
 * 列出它們，P1-14 等衝突解決之後再判斷（解決時寫回確認時的內容就不算修改）。一般的比較本來就看不到它們（head 和 base 相同）。
 * P1-14 的影響確認串用同一個判斷（D275：只改順序、只改 `derivedFrom` 都不算修改）。
 */
export function comparisonDiff(comparison: ChangeSetComparison): SemanticDiff {
	if (!comparison.since) return semanticDiff(comparison.base.index, comparison.head.index, PRODUCT_IMPACT_POLICY)
	const own = ownChangesSince({ base: comparison.since.base.index, head: comparison.since.head.index }, { base: comparison.base.index, head: comparison.head.index }, PRODUCT_IMPACT_POLICY)
	const files = new Set(comparison.changeSet.conflicts.map(conflict => conflict.path))
	const keys = new Set(comparison.changeSet.conflicts.map(conflict => conflict.key))
	return { nodes: own.nodes.filter(node => !files.has(node.file) && !keys.has(node.id)) }
}

/** 出發點裡的 Lifecycle 的行為差異（P1-24）：`base` 是比較的起點。 */
export function lifecycleBehaviorOf(base: ChangeSetComparison['base']['index'], head: ChangeSetComparison['head']['index'], sources: readonly ImpactSource[]): LifecycleBehavior {
	return lifecycleBehavior(base, head, sources.filter(source => source.kind === 'lifecycle').map(source => source.id))
}

/** 整個變更集的 Impact（不分頁），和 {@link ImpactService.impact} 不帶 `refs`、`since` 時的結果相同。 */
export type FullImpact = Readonly<{ sources: readonly ImpactSource[]; affected: readonly AffectedNode[]; changed: ReadonlySet<string> }>

/** D149「這個變更集也改到它」的節點：diff 裡除了只改順序（`rank`）和 Feature 只搬章以外的都算（見檔頭）。 */
export function changedByChangeSet(diff: readonly NodeChange[]): ReadonlySet<string> {
	const moved = (node: NodeChange) => node.movedFrom !== undefined && node.kind === 'rule'
	return new Set(diff.filter(node => !(node.status === 'unchanged' && !node.notesChanged && node.hintsChanged === undefined && node.sourceChanged !== true && !moved(node))).map(node => node.id))
}

/**
 * 變更集（base 到 head）的 Impact，不分頁（P1-14 的影響確認串和 merge 前的檢查用，22 §3、27 §3.1）。`files` 給了時只把這些檔案裡的
 * 節點當成被改的（合併變更集只看重新撰寫的資源，22 §3），「這個變更集也改到它」也只算這些檔案裡的節點。
 */
export function fullImpact(comparison: ChangeSetComparison, files?: ReadonlySet<string>): FullImpact {
	const head = comparison.head.index
	const diff = semanticDiff(comparison.base.index, head, PRODUCT_IMPACT_POLICY).nodes.filter(node => files === undefined || files.has(node.file))
	const changed = changedByChangeSet(diff)
	const sources = diff.filter(node => node.affectsReferrers).map(node => ({ id: node.id, kind: node.kind, file: node.file, status: node.status }))
	return { sources, affected: computeImpact(head, sources.map(source => source.id), PRODUCT_IMPACT_POLICY, changed, comparison.base.index), changed }
}

export function createImpactService(options: Readonly<{ changeSets: () => ChangeSetService }>): ImpactService {
	const compare = (idOrSlug: string, changeSetId: string, actor: ProjectActor, query: Readonly<{ base?: string; since?: SincePoint }>) =>
		options.changeSets().compareIndexes(idOrSlug, changeSetId, actor, PRODUCT_WORKSPACE_INDEX, query.since ? { since: query.since } : query.base === undefined ? {} : { base: query.base })

	const diffOf = comparisonDiff

	const sinceOf = (comparison: ChangeSetComparison) => comparison.since ? { since: { base: comparison.since.base.commit, head: comparison.since.head.commit } } : {}

	return Object.freeze({
		async changes(idOrSlug: string, changeSetId: string, actor: ProjectActor, query: ChangesQuery = {}): Promise<ChangeSetChanges> {
			const comparison = await compare(idOrSlug, changeSetId, actor, query)
			const diff = diffOf(comparison)
			const shown = page(diff.nodes, query)
			return { changeSet: changeSetOf(comparison), base: comparison.base.commit, head: comparison.head.commit, ...sinceOf(comparison), nodes: await withTitles(comparison, shown.items), total: diff.nodes.length, ...(shown.nextCursor === undefined ? {} : { nextCursor: shown.nextCursor }) }
		},

		async impact(idOrSlug: string, changeSetId: string, actor: ProjectActor, query: ImpactQuery = {}): Promise<ChangeSetImpact> {
			const comparison = await compare(idOrSlug, changeSetId, actor, query)
			const head = comparison.head.index
			const diff = diffOf(comparison)
			// D149「這個變更集也改到它」照核准規則：和 base 比，只改 notes 或位置也算，只改順序不算（21 §5〔推得〕，見檔頭）。
			const changed = changedByChangeSet(semanticDiff(comparison.base.index, head, PRODUCT_IMPACT_POLICY).nodes)
			let sources: readonly ImpactSource[]
			let unknownRefs: readonly string[] = []
			if (query.refs !== undefined) {
				const refs = [...new Set(query.refs)]
				sources = refs.flatMap((id) => {
					const node = head.resolve(id)[0]
					return node ? [{ id, kind: node.kind, file: node.file, status: 'given' as const }] : []
				})
				unknownRefs = refs.filter(id => !sources.some(source => source.id === id))
			}
			else sources = diff.nodes.filter(node => node.affectsReferrers).map(node => ({ id: node.id, kind: node.kind, file: node.file, status: node.status }))
			// 這次拿掉的 governedBy：和比較的起點（base，或給 `since` 時那個時間點的 head）比。
			const previous = query.refs !== undefined ? undefined : comparison.since?.head.index ?? comparison.base.index
			const affected = computeImpact(head, sources.map(source => source.id), PRODUCT_IMPACT_POLICY, changed, previous)
			const shown = page(affected, query)
			const ruleIds = [...sources.filter(source => source.kind === 'rule').map(source => source.id), ...affected.filter(node => node.kind === 'rule').map(node => node.id)]
			const behavior = previous ? await decisionTableBehavior(previous, head, ruleIds) : undefined
			return {
				changeSet: changeSetOf(comparison),
				base: query.refs !== undefined ? null : comparison.base.commit,
				head: comparison.head.commit,
				...(query.refs !== undefined ? {} : sinceOf(comparison)),
				sources: sources.slice(0, MAX_IMPACT_LIMIT),
				totalSources: sources.length,
				affected: shown.items,
				totalAffected: affected.length,
				...(shown.nextCursor === undefined ? {} : { nextCursor: shown.nextCursor }),
				unknownRefs,
				...(behavior ? { decisionTables: behavior } : {}),
				...(previous ? { lifecycles: lifecycleBehaviorOf(previous, head, sources) } : {}),
			}
		},
	})
}
