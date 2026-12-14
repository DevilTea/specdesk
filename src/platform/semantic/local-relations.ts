import type { DerivedIndex, IndexedReference } from '../derived-index/index'

/**
 * 局部關聯圖（P1-26、W-03i1；11 §6〔共識：D142〕）：以一個節點為中心，列出一到兩層的關聯和結構性引用。和 Impact（21 §5）共用衍生索引：
 * 只看索引裡的引用（{@link DerivedIndex.referencesFrom}、{@link DerivedIndex.referencesTo}），不另外存資料，也不做全域的圖。
 *
 * - **節點的粒度是資源**（D147、D321）：引用的目標是內嵌元素（公式、Predicate、名詞的欄位、enum 值，W-03d）時，邊連到持有它的資源，
 *   `element` 記下是哪一個元素。資源引用自己裡面的元素（Rule 的公式互相引用）不畫。
 * - **兩個方向都列**：中心引用的（`from` 是中心）和引用中心的（`to` 是中心）。和 Impact 不同，這裡不篩關係：`derivedFrom`、Rule 的 `parent`
 *   也畫出來，因為畫面要回答的是「這個節點連到哪些資源」，不是「誰受影響」〔推得：D142〕。
 * - **目標不存在**（validate 的 error，D110）：照樣列成節點，標 `missing`，畫面上看得出這條引用是斷的。
 * - **已軟刪除的節點**照樣列，標 `deleted`（D58：讀取預設不列出，關聯圖要看得到斷在哪裡）。
 * - **畫哪些邊**：從中心一層一層往外走，走到的節點的引用都畫，所以每條邊至少有一端比 `depth` 近。一層時只有碰到中心的邊；兩層時第一層
 *   節點之間、第一層到第二層的邊也在，第二層節點彼此之間的不在（那要再往外走一層才知道）。
 * - **上限**：節點超過 {@link RelationOptions.limit} 時不再往外加，`truncated` 是 true；中心和第一層先放。邊的兩端都是列出來的節點。
 *
 * 結果是決定性的：節點依距離、種類、ID 排序，邊依來源、目標、關係、位置排序。
 */

export const DEFAULT_RELATION_DEPTH = 1
export const MAX_RELATION_DEPTH = 2
export const DEFAULT_RELATION_LIMIT = 80
export const MAX_RELATION_LIMIT = 200

export type RelationNode = Readonly<{
	id: string
	/** 資源的種類；目標不存在時是 `missing`。 */
	kind: string
	/** 離中心幾層：0 是中心。 */
	distance: number
	deleted: boolean
	missing?: true
}>

export type RelationEdge = Readonly<{
	/** 持有引用的資源。 */
	from: string
	/** 被引用的資源（目標是內嵌元素時是持有它的資源）。 */
	to: string
	/** 關係（`motivates`、`demonstrates`、`constrains`）或結構性引用的名稱。 */
	relation: string
	category: IndexedReference['category']
	/** 目標是內嵌元素時：那個元素。 */
	element?: Readonly<{ id: string; kind: string }>
}>

export type LocalRelations = Readonly<{
	center: string
	depth: number
	nodes: readonly RelationNode[]
	edges: readonly RelationEdge[]
	/** 節點超過上限，外圈沒有列完。 */
	truncated: boolean
}>

export type RelationOptions = Readonly<{ depth?: number; limit?: number }>

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0

/** 引用的目標所在的資源：目標是資源本身時就是它，是內嵌元素時是持有它的資源；都找不到時是 undefined。 */
function targetResource(index: DerivedIndex, target: string): Readonly<{ id: string; element?: Readonly<{ id: string; kind: string }> }> | undefined {
	if (index.resolve(target).length > 0) return { id: target }
	const element = index.elements.get(target)?.[0]
	return element ? { id: element.holder.id, element: { id: element.id, kind: element.kind } } : undefined
}

/** `center` 不是索引裡的資源時回傳 undefined。 */
export function localRelations(index: DerivedIndex, center: string, options: RelationOptions = {}): LocalRelations | undefined {
	const root = index.resolve(center)[0]
	if (!root) return undefined
	const depth = Math.min(Math.max(Math.trunc(options.depth ?? DEFAULT_RELATION_DEPTH), 1), MAX_RELATION_DEPTH)
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_RELATION_LIMIT), 1), MAX_RELATION_LIMIT)
	const nodes = new Map<string, RelationNode>([[center, { id: center, kind: root.kind, distance: 0, deleted: root.deleted }]])
	const edges = new Map<string, RelationEdge>()
	let truncated = false

	const nodeOf = (id: string, distance: number): RelationNode => {
		const found = index.resolve(id)[0]
		return found ? { id, kind: found.kind, distance, deleted: found.deleted } : { id, kind: 'missing', distance, deleted: false, missing: true }
	}
	/** 這個資源的鄰居：它引用的，和引用它（或它裡面的元素）的。 */
	const neighbours = (id: string): readonly RelationEdge[] => {
		const found: RelationEdge[] = []
		for (const reference of index.referencesFrom(id)) {
			const target = targetResource(index, reference.target)
			found.push({ from: id, to: target?.id ?? reference.target, relation: reference.relation, category: reference.category, ...(target?.element ? { element: target.element } : {}) })
		}
		for (const target of [id, ...index.elementsIn(id).map(element => element.id)]) {
			for (const reference of index.referencesTo(target)) {
				const element = target === id ? undefined : index.elements.get(target)?.find(item => item.holder.id === id)
				found.push({ from: reference.source.id, to: id, relation: reference.relation, category: reference.category, ...(element ? { element: { id: element.id, kind: element.kind } } : {}) })
			}
		}
		return found.filter(edge => edge.from !== edge.to).sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.relation, b.relation) || compare(a.element?.id ?? '', b.element?.id ?? ''))
	}

	let frontier = [center]
	for (let distance = 1; distance <= depth && frontier.length > 0; distance += 1) {
		const next: string[] = []
		for (const id of frontier) {
			for (const edge of neighbours(id)) {
				const other = edge.from === id ? edge.to : edge.from
				if (!nodes.has(other)) {
					if (nodes.size >= limit) {
						truncated = true
						continue
					}
					const node = nodeOf(other, distance)
					nodes.set(other, node)
					// 不存在的目標沒有引用可以往外走。
					if (!node.missing) next.push(other)
				}
				edges.set(`${edge.from}\n${edge.to}\n${edge.relation}\n${edge.element?.id ?? ''}`, edge)
			}
		}
		frontier = next.sort(compare)
	}
	return Object.freeze({
		center,
		depth,
		nodes: Object.freeze([...nodes.values()].sort((a, b) => a.distance - b.distance || compare(a.kind, b.kind) || compare(a.id, b.id))),
		edges: Object.freeze([...edges.values()].sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.relation, b.relation) || compare(a.element?.id ?? '', b.element?.id ?? ''))),
		truncated,
	})
}
