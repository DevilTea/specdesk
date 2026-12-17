import type { ChangedNode } from './readiness-view'

/**
 * 變更集頁「改了什麼」的純邏輯（D182：核准的是審查的人在這裡看到的版本）：把語意 diff（`…/changes` 的 `nodes`）整理成各種類的數量和
 * 依種類分組的清單，讓審查的人先看懂改了哪些節點，不用讀檔案路徑。
 *
 * - **種類的順序**：照讀規格的順序，Story → Feature → Rule → Scenario → 名詞 → Lifecycle，其他種類排最後。
 * - **內嵌元素**（帶 `holder` 的節點，例如 Scenario 的例子列，D357）不另外列：它們是持有它的資源的一部分，改了它，持有的資源也算修改。
 * - **狀態**：`unchanged` 的節點只改了 notes、來源欄位、所屬的 Feature 或順序（引用方不受影響，D147、D254、D271），算成「小修改」，
 *   和內容的修改（`modified`）分開數。每個節點另外列出改了哪幾樣（{@link changeDetails}）。
 * - **組內的順序**：照變更集版本的大綱（`order`，Feature 的 Rule 照 rank）；大綱裡沒有的（例如已經移除的節點）排在後面，依 ID。
 */

/** 分組的種類順序（語意節點）。 */
export const SUMMARY_KINDS = ['story', 'feature', 'rule', 'scenario', 'noun', 'lifecycle'] as const
/** Asset 不是語意節點（D154）：自己一組，排在語意節點後面，不算進語意節點的總數。 */
export type SummaryKind = typeof SUMMARY_KINDS[number] | 'asset' | 'other'

/**
 * 數量的狀態，依這個順序顯示。`minor` 是 `unchanged`（只改 notes、來源、所屬或順序）。`addedDeleted` 是這個變更集新增、又在這個
 * 變更集裡軟刪除的（語意 diff 是 `added`、head 裡已刪除）：只寫「新增」會讓人以為 merge 後會多一個。
 */
export const SUMMARY_STATUSES = ['added', 'addedDeleted', 'modified', 'minor', 'restored', 'deleted', 'removed'] as const
export type SummaryStatus = typeof SUMMARY_STATUSES[number]

/** 一個節點除了內容以外改了什麼。 */
export type ChangeDetail = 'notes' | 'source' | 'moved' | 'reordered'

export type SummaryItem = Readonly<{
	id: string
	kind: SummaryKind
	status: SummaryStatus
	details: readonly ChangeDetail[]
	/** Rule：所屬的 Feature。 */
	parent?: string
	/** 搬到另一個 Feature 的 Rule：原本的 Feature。 */
	movedFrom?: string
}>

export type SummaryGroup = Readonly<{
	kind: SummaryKind
	items: readonly SummaryItem[]
	/** 這一組各狀態的數量（只有出現的狀態），依 {@link SUMMARY_STATUSES} 的順序。 */
	counts: readonly Readonly<{ status: SummaryStatus; count: number }>[]
}>

export type ChangeSummary = Readonly<{
	/** 列出的語意節點數（不含內嵌元素和 Asset）。 */
	total: number
	/** 列出的 Asset 數。 */
	assets: number
	/** 各狀態的數量：每個狀態一列，列出各種類的數量（依種類的順序）。 */
	byStatus: readonly Readonly<{ status: SummaryStatus; kinds: readonly Readonly<{ kind: SummaryKind; count: number }>[] }>[]
	groups: readonly SummaryGroup[]
}>

const KNOWN = new Set<string>(SUMMARY_KINDS)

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
	if (node.sourceChanged) details.push('source')
	if (node.movedFrom !== undefined) details.push('moved')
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
	const items: SummaryItem[] = nodes.filter(node => node.holder === undefined).map(node => ({
		id: node.id,
		kind: summaryKind(node.kind),
		status: summaryStatus(node.status, node.deleted === true),
		details: changeDetails(node),
		...(node.parent === undefined ? {} : { parent: node.parent }),
		...(node.movedFrom === undefined ? {} : { movedFrom: node.movedFrom }),
	}))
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
	return { total: items.length - assets, assets, byStatus, groups }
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
