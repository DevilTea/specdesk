import { type ChangedNode, EXAMPLE_ROW_KIND } from './readiness-view'

/**
 * 變更集頁「改了什麼」的純邏輯（D182：核准的是審查的人在這裡看到的版本）：把語意 diff（`…/changes` 的 `nodes`）整理成各種類的數量和
 * 依種類分組的清單，讓審查的人先看懂改了哪些節點，不用讀檔案路徑。
 *
 * - **種類的順序**：照讀規格的順序，Story → Feature → Rule → Scenario → 名詞 → Lifecycle，再來是章的清單（D460；diff 裡自己一筆，D477），其他種類排最後。
 * - **內嵌元素**（帶 `holder` 的節點，目前只有 Scenario 的例子列，D357）不另外列：它們是持有它的資源的一部分，改了它，持有的資源也算修改。
 *   持有的資源本身不在 diff 裡時照樣列出（`modified`），本身只有小修改時也算 `modified`；改了哪些列記在那一項的 `rows`，同一個資源只列一次。
 *   這樣「改了什麼」的 Scenario 和交接準備度（`readiness-view.ts`）一樣，把例子列算成持有它的 Scenario。
 *   已知的限制：例子列從一個 Scenario 搬到另一個時，diff 的 `holder` 是 head 的，只列 head 的 Scenario（和交接準備度相同）。
 * - **狀態**：`unchanged` 的節點只改了 notes、顯示提示、來源欄位、所屬的 Feature 或順序（引用方不受影響，D147、D254、D271），算成「小修改」，
 *   和內容的修改（`modified`）分開數。每個節點另外列出改了哪幾樣（{@link changeDetails}）。
 * - **組內的順序**：照變更集版本的大綱（`order`，Feature 的 Rule 照 rank）；大綱裡沒有的（例如已經移除的節點）排在後面，依 ID。
 */

/** 分組的種類順序（語意節點）。 */
export const SUMMARY_KINDS = ['story', 'feature', 'rule', 'scenario', 'noun', 'operation', 'lifecycle', 'chapters'] as const
/** Asset 不是語意節點（D154）：自己一組，排在語意節點後面，不算進語意節點的總數。 */
export type SummaryKind = typeof SUMMARY_KINDS[number] | 'asset' | 'other'

/**
 * 數量的狀態，依這個順序顯示。`minor` 是 `unchanged`（只改 notes、顯示提示、來源、所屬或順序）。`addedDeleted` 是這個變更集新增、又在這個
 * 變更集裡軟刪除的（語意 diff 是 `added`、head 裡已刪除）：只寫「新增」會讓人以為 merge 後會多一個。
 */
export const SUMMARY_STATUSES = ['added', 'addedDeleted', 'modified', 'minor', 'restored', 'deleted', 'removed'] as const
export type SummaryStatus = typeof SUMMARY_STATUSES[number]

/** 一個節點除了內容以外改了什麼：`moved` 是 Rule 搬到另一個 Feature，`chapter` 是 Feature 搬到另一章（D477），`keyScenarios`、`decisionTableExample` 是顯示提示（D534）。 */
export type ChangeDetail = 'notes' | 'keyScenarios' | 'decisionTableExample' | 'source' | 'moved' | 'chapter' | 'reordered'

export type SummaryItem = Readonly<{
	id: string
	kind: SummaryKind
	status: SummaryStatus
	details: readonly ChangeDetail[]
	/** Rule：所屬的 Feature。 */
	parent?: string
	/** 搬到另一個 Feature 的 Rule：原本的 Feature。搬到另一章的 Feature：原本的章，從未分章搬來是 `null`。 */
	movedFrom?: string | null
	/** 章的清單：改了什麼（{@link ChangedNode.chapterChanges}）。 */
	chapterChanges?: ChangedNode['chapterChanges']
	/** 這個資源持有的、有改的例子列，各狀態的數量（只有出現的狀態），依 {@link SUMMARY_STATUSES} 的順序。沒有改到例子列時沒有這個欄位。 */
	rows?: readonly Readonly<{ status: SummaryStatus; count: number }>[]
}>

export type SummaryGroup = Readonly<{
	kind: SummaryKind
	items: readonly SummaryItem[]
	/** 這一組各狀態的數量（只有出現的狀態），依 {@link SUMMARY_STATUSES} 的順序。 */
	counts: readonly Readonly<{ status: SummaryStatus; count: number }>[]
}>

export type ChangeSummary = Readonly<{
	/** 列出的語意節點數（不含內嵌元素、Asset 和章的清單：章的清單不是語意節點）。 */
	total: number
	/** 列出的 Asset 數。 */
	assets: number
	/** 各狀態的數量：每個狀態一列，列出各種類的數量（依種類的順序）。 */
	byStatus: readonly Readonly<{ status: SummaryStatus; kinds: readonly Readonly<{ kind: SummaryKind; count: number }>[] }>[]
	groups: readonly SummaryGroup[]
}>

const KNOWN = new Set<string>(SUMMARY_KINDS)

/** 內嵌元素的種類 → 持有它的資源的種類（diff 只帶 `holder` 的 ID）。 */
const HOLDER_KINDS: Readonly<Record<string, SummaryKind>> = { [EXAMPLE_ROW_KIND]: 'scenario' }

export function summaryKind(kind: string): SummaryKind {
	return KNOWN.has(kind) ? kind as SummaryKind : kind === 'asset' ? 'asset' : 'other'
}

/** `deleted` 是 head 裡已軟刪除（{@link ChangedNode.deleted}）。 */
export function summaryStatus(status: string, deleted = false): SummaryStatus {
	switch (status) {
		case 'added':
			return deleted ? 'addedDeleted' : 'added'
		case 'modified':
		case 'restored':
		case 'deleted':
		case 'removed':
			return status
		default:
			return 'minor'
	}
}

/** 內容以外改了的部分，依固定的順序。 */
export function changeDetails(node: ChangedNode): readonly ChangeDetail[] {
	const details: ChangeDetail[] = []
	if (node.notesChanged) details.push('notes')
	for (const hint of ['keyScenarios', 'decisionTableExample'] as const) if (node.hintsChanged?.includes(hint)) details.push(hint)
	if (node.sourceChanged) details.push('source')
	if (node.movedFrom !== undefined) details.push(node.kind === 'feature' ? 'chapter' : 'moved')
	if (node.reordered) details.push('reordered')
	return details
}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 整理語意 diff。`order` 是大綱裡節點的位置（{@link outlineOrder}），沒有的排在後面。
 */
export function summarizeChanges(nodes: readonly ChangedNode[], order: ReadonlyMap<string, number> = new Map()): ChangeSummary {
	// 內嵌元素依持有它的資源分組，數各狀態的列數。
	const embedded = new Map<string, { kind: SummaryKind; statuses: SummaryStatus[] }>()
	for (const node of nodes) {
		if (node.holder === undefined) continue
		const entry = embedded.get(node.holder) ?? { kind: HOLDER_KINDS[node.kind] ?? 'other', statuses: [] }
		entry.statuses.push(summaryStatus(node.status, node.deleted === true))
		embedded.set(node.holder, entry)
	}
	const rowCounts = (statuses: readonly SummaryStatus[]) => SUMMARY_STATUSES.flatMap((status) => {
		const count = statuses.filter(item => item === status).length
		return count ? [{ status, count }] : []
	})
	const own = nodes.filter(node => node.holder === undefined)
	const items: SummaryItem[] = own.map((node) => {
		const rows = embedded.get(node.id)
		const status = summaryStatus(node.status, node.deleted === true)
		return {
			id: node.id,
			kind: summaryKind(node.kind),
			// 只有小修改的資源，例子列改了就是內容的修改。
			status: rows && status === 'minor' ? 'modified' : status,
			details: changeDetails(node),
			...(node.parent === undefined ? {} : { parent: node.parent }),
			...(node.movedFrom === undefined ? {} : { movedFrom: node.movedFrom }),
			...(node.chapterChanges === undefined ? {} : { chapterChanges: node.chapterChanges }),
			...(rows ? { rows: rowCounts(rows.statuses) } : {}),
		}
	})
	const listed = new Set(own.map(node => node.id))
	for (const [holder, rows] of embedded) {
		if (listed.has(holder)) continue
		items.push({ id: holder, kind: rows.kind, status: 'modified', details: [], rows: rowCounts(rows.statuses) })
	}
	const position = (id: string) => order.get(id) ?? Number.POSITIVE_INFINITY
	const kinds: SummaryKind[] = [...SUMMARY_KINDS, 'asset', 'other']
	const groups: SummaryGroup[] = kinds.flatMap((kind) => {
		const inKind = items.filter(item => item.kind === kind).sort((a, b) => (position(a.id) - position(b.id)) || compareCodeUnits(a.id, b.id))
		if (!inKind.length) return []
		const counts = SUMMARY_STATUSES.flatMap((status) => {
			const count = inKind.filter(item => item.status === status).length
			return count ? [{ status, count }] : []
		})
		return [{ kind, items: inKind, counts }]
	})
	const byStatus = SUMMARY_STATUSES.flatMap((status) => {
		const counts = groups.flatMap((group) => {
			const count = group.items.filter(item => item.status === status).length
			return count ? [{ kind: group.kind, count }] : []
		})
		return counts.length ? [{ status, kinds: counts }] : []
	})
	const assets = items.filter(item => item.kind === 'asset').length
	const chapterLists = items.filter(item => item.kind === 'chapters').length
	return { total: items.length - assets - chapterLists, assets, byStatus, groups }
}

/** 大綱的節點位置：節點依大綱的順序編號，Feature 的 Rule 緊接在 Feature 後面（照 rank）。 */
export function outlineOrder(entries: readonly Readonly<{ id: string; rules?: readonly Readonly<{ id: string }>[] }>[]): ReadonlyMap<string, number> {
	const order = new Map<string, number>()
	for (const entry of entries) {
		if (!order.has(entry.id)) order.set(entry.id, order.size)
		for (const rule of entry.rules ?? []) if (!order.has(rule.id)) order.set(rule.id, order.size)
	}
	return order
}

/** 改到的檔案裡，不是語意節點所在的檔案、也不是 Workspace 設定的（例如 Asset、主題、範例資料）。 */
export function nonNodePaths(paths: readonly string[], nodes: readonly Readonly<{ file?: string }>[]): readonly string[] {
	const files = new Set(nodes.flatMap(node => node.file === undefined ? [] : [node.file]))
	return paths.filter(path => path !== 'workspace.json' && !files.has(path))
}

/** 一組預設要不要展開：30 個以內直接展開（一個 Feature 的 Rule 通常在這個數量內，審查的人不必一條條點開），更多的收起來只看數量。 */
export const SUMMARY_OPEN_LIMIT = 30
