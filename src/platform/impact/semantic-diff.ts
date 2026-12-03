import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord, type JsonObject } from '../../domain/validation'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import type { DerivedIndex, IndexedNode, IndexedResource } from '../derived-index/index'

/**
 * 語意 diff 和節點的 digest（P1-13；21 §5，D147、D247、D254）。
 *
 * **節點和身分**：比對的單位是衍生索引（P1-04）的節點，以內部 ID 認：每個集合資源（Story、Feature、Contract、Scenario、Lifecycle，
 * 和之後登記的集合）、內嵌的 Rule 和 Clause（D247：不以 Feature、Contract 為單位）、每個 Asset。ID 由工具配發、不會變（D134），所以
 * 搬到另一個 Feature 的 Rule（ID 不變）還是同一個節點，Rule 和 Clause 互轉也是（種類改變算修改）。
 *
 * **digest**（{@link nodeDigests}）：每個節點一個 `sha256:<hex>`，是下面這份內容的 canonical JSON（`canonical-json.ts`）的雜湊：
 *
 * | 節點 | 內容 |
 * | --- | --- |
 * | 集合資源 | 種類、實際的刪除狀態、檔案內容去掉 `id`、刪除標記、內嵌節點所在的欄位（Feature 的 `rules`、Contract 的 `clauses`）和 `notes` |
 * | Rule、Clause | 種類、實際的刪除狀態（自己的刪除標記，或所在的資源已軟刪除）、節點的內容去掉 `id`、刪除標記和 `notes` |
 * | Asset | 種類、刪除狀態、`asset.json` 的中繼資料（`name`、`mediaType`、`size`、`digest`）；替換內容一定改到 `digest`（D154） |
 * | 讀不懂的檔案 | 只有種類和「讀不懂」：merge 本來就被擋（D110），兩邊都讀不懂時當成沒改 |
 *
 * - `notes` 不屬於規格（D69），只改它不讓引用方受影響（D147），所以不算進 digest；另外記一份 `notes` 的雜湊，diff 才看得出「只改了
 *   `notes`」。
 * - Rule、Clause 的位置（順序、在哪個 Feature 或 Contract）不算進 digest：只調整順序不讓引用方受影響（D254）；搬移只改位置，節點的
 *   內容不變，D247 說「比對檔案裡每個節點的內容」，所以也不算〔推得：D247、D254〕。Feature、Contract 自己的 digest 不含內嵌節點
 *   （D247：「引用 Feature、Contract 本身，而它自己的欄位改了」才受影響）。
 * - 關係目標的清單是集合（21 §5〔推得：D147、D247、D254〕）：算 digest 之前先排序，只換順序不算修改。關聯（`motivates`、
 *   `demonstrates`、`constrains`）一律如此；結構性引用的清單要在 {@link ImpactPolicy.unorderedStructuralRelations} 登記（例如範例
 *   資料的引用），因為有些結構性引用的順序有意義（例如決策表的條件）。
 * - 其他任何欄位改了都算（D147：改動者不能宣告「不影響下游」），包括 title、敘述這類用語欄位（21 §5〔推得：D147、D243〕）和 Asset 的
 *   名稱〔推得：D147、D154〕。
 * - 同一個 ID 有好幾個節點時（D255 的重複），digest 是每一份的 digest 排序後再雜湊；驗證本來就擋 merge。
 * - 交接的 pin（D247：`pinned.resources` 另外記每個節點的 digest，18 §2.1）用同一個 digest，版本一致和 Impact 的判斷一致。
 *
 * **diff**（{@link semanticDiff}）：兩份索引（base、head）的節點逐一比對 digest。只列出有差別的節點，每一筆的 `status`：
 *
 * | status | 意思 | 引用方受影響 |
 * | --- | --- | --- |
 * | `added` | head 有、base 沒有 | 是 |
 * | `removed` | base 有、head 整個不見（不是軟刪除；merge 會擋，21 §4） | 是 |
 * | `deleted`、`restored` | 刪除狀態改變（D58、D252；Feature、Contract 軟刪除時它的 Rule、Clause 也算） | 是 |
 * | `modified` | digest 改變 | 是 |
 * | `unchanged` | digest 相同，只改了 `notes`、位置或順序（`notesChanged`、`movedFrom`、`reordered`） | 否 |
 *
 * 結果依檔案、ID 排序，同樣的兩份內容一定得到同樣的結果。成本是兩份索引的節點各走一遍（O(節點數)）。
 */

/** Impact 和語意 diff 的產品規則（`src/product/workspace-impact.ts`）。 */
export type ImpactPolicy = Readonly<{
	/** 資源種類 → 內嵌節點所在的欄位（不算進資源自己的 digest，D247）。 */
	embeddedFields: Readonly<Partial<Record<string, string>>>
	/** 每個節點都不算進 digest 的欄位（D147 的 `notes`）。 */
	ignoredFields: readonly string[]
	/** 不讓來源受影響的關係（D147 的 `derivedFrom`）。 */
	excludedRelations: readonly string[]
	/** 兩個方向都算的關係（D147 的 `governedBy`）：來源改了，目標也受影響。 */
	bidirectionalRelations: readonly string[]
	/** 從不算受影響的資源種類（D147：主題、草圖不是權威內容）。 */
	unaffectedKinds: readonly string[]
	/** 資源種類的內容分類（影響確認串依分類開，27 §3.1）；沒有分類（例如 Asset，D154）是 null。 */
	categoryOf: (kind: string) => string | null
	/**
	 * 目標清單是集合、順序沒有意義的結構性引用（例如之後範例資料的引用清單）。關聯（21 §3）的目標清單一律是集合，不必列在這裡
	 * （21 §5〔推得：D147、D247、D254〕）。
	 */
	unorderedStructuralRelations?: readonly string[]
}>

/** 一個節點在一份索引裡的狀態。 */
export type NodeState = Readonly<{
	id: string
	kind: string
	embedded: boolean
	/** 內嵌節點所在的資源 ID。 */
	owner?: string
	file: string
	/** 實際上已軟刪除（內嵌節點包括所在的資源已軟刪除）。 */
	deleted: boolean
	/** Impact 用的 digest（不含 `notes`、位置）。 */
	digest: string
	/** `notes` 的雜湊（只用來看出「只改了 `notes`」）。 */
	notesDigest: string
	/** 同一個 ID 有好幾個節點（D255）。 */
	duplicate: boolean
}>

function sha256(text: string): string {
	return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

function omit(value: Readonly<Record<string, unknown>>, keys: readonly string[]): Record<string, unknown> {
	const result: Record<string, unknown> = {}
	for (const [key, item] of Object.entries(value)) if (!keys.includes(key)) result[key] = item
	return result
}

function pick(value: Readonly<Record<string, unknown>>, keys: readonly string[]): Record<string, unknown> {
	const result: Record<string, unknown> = {}
	for (const key of keys) if (Object.hasOwn(value, key)) result[key] = value[key]
	return result
}

/** `/rules/3` 這種一層欄位、一個位置的 pointer 指到的內嵌節點內容。 */
function embeddedContent(data: JsonObject, pointer: string): Readonly<Record<string, unknown>> | undefined {
	const [, field, position] = pointer.split('/')
	if (field === undefined || position === undefined) return undefined
	const list = data[field]
	const item = Array.isArray(list) ? list[Number(position)] : undefined
	return isRecord(item) ? item : undefined
}

/**
 * 節點持有的、目標清單是集合的引用所在的陣列（相對於節點內容的 pointer，例如 `/demonstrates`、Clause 的 `/constrains`）：關聯一律是，
 * 結構性引用照 {@link ImpactPolicy.unorderedStructuralRelations}。只收位置的最後一段是索引的引用（`/demonstrates/0`）。
 */
function unorderedLists(index: DerivedIndex, node: IndexedNode, policy: ImpactPolicy): readonly string[] {
	const lists = new Set<string>()
	for (const reference of index.referencesFrom(node.id)) {
		if (reference.file !== node.file || !reference.path.startsWith(`${node.pointer}/`)) continue
		if (reference.category !== 'relation' && !(policy.unorderedStructuralRelations ?? []).includes(reference.relation)) continue
		const relative = reference.path.slice(node.pointer.length)
		const slash = relative.lastIndexOf('/')
		if (slash > 0 && /^\d+$/u.test(relative.slice(slash + 1))) lists.add(relative.slice(0, slash))
	}
	return [...lists]
}

/** 把 `pointers` 指到的字串陣列排序（只複製路徑上的物件，不改原本的內容）。 */
function sortLists(content: Readonly<Record<string, unknown>>, pointers: readonly string[]): Readonly<Record<string, unknown>> {
	let result = content
	for (const pointer of pointers) {
		const segments = pointer.split('/').slice(1)
		const replace = (value: unknown, depth: number): unknown => {
			if (depth === segments.length) return Array.isArray(value) && value.every(item => typeof item === 'string') ? [...value].sort() : value
			if (!isRecord(value) || !Object.hasOwn(value, segments[depth]!)) return value
			return { ...value, [segments[depth]!]: replace(value[segments[depth]!], depth + 1) }
		}
		result = replace(result, 0) as Readonly<Record<string, unknown>>
	}
	return result
}

function stateOf(node: IndexedNode, content: Readonly<Record<string, unknown>> | undefined, policy: ImpactPolicy, drop: readonly string[], lists: readonly string[] = []): Omit<NodeState, 'duplicate'> {
	const base = { id: node.id, kind: node.kind, embedded: node.embedded, ...(node.owner === undefined ? {} : { owner: node.owner }), file: node.file, deleted: node.deleted }
	if (content === undefined) return { ...base, digest: sha256(canonicalJsonStringify({ kind: node.kind, unreadable: true })), notesDigest: sha256('') }
	return {
		...base,
		digest: sha256(canonicalJsonStringify({ kind: node.kind, deleted: node.deleted, content: omit(sortLists(content, lists), [...drop, ...policy.ignoredFields]) })),
		notesDigest: sha256(canonicalJsonStringify(pick(content, policy.ignoredFields))),
	}
}

/**
 * 一份索引裡每個節點的狀態和 digest（見檔頭的表）。交接的 pin（D247、18 §2.1）和 diff 共用。結果依 ID 查；同一個 ID 有好幾個節點時
 * 合成一筆（`duplicate`）。
 */
export function nodeDigests(index: DerivedIndex, policy: ImpactPolicy): ReadonlyMap<string, NodeState> {
	const byFile = new Map<string, IndexedResource>(index.resources.map(resource => [resource.file, resource]))
	const result = new Map<string, NodeState>()
	for (const [id, nodes] of index.nodes) {
		const states = nodes.map((node) => {
			if (node.kind === ASSET_RESOURCE_KIND && !node.embedded) {
				const asset = index.assets.get(id)
				return stateOf(node, asset && asset.file === node.file ? asset.data : undefined, policy, [])
			}
			const resource = byFile.get(node.file)
			if (!node.embedded) {
				const field = resource ? policy.embeddedFields[resource.kind] : undefined
				return stateOf(node, resource?.data, policy, field === undefined ? [] : [field], unorderedLists(index, node, policy))
			}
			return stateOf(node, resource ? embeddedContent(resource.data, node.pointer) : undefined, policy, ['id', 'deleted'], unorderedLists(index, node, policy))
		})
		const first = states.find(state => !state.embedded) ?? states[0]!
		result.set(id, states.length === 1
			? { ...first, duplicate: false }
			: { ...first, digest: sha256(states.map(state => state.digest).sort().join('\n')), notesDigest: sha256(states.map(state => state.notesDigest).sort().join('\n')), duplicate: true })
	}
	return result
}

export type NodeChangeStatus = 'added' | 'removed' | 'deleted' | 'restored' | 'modified' | 'unchanged'

/** 語意 diff 的一筆：一個有差別的節點（head 的狀態；`removed` 是 base 的狀態）。 */
export type NodeChange = Readonly<{
	id: string
	kind: string
	embedded: boolean
	owner?: string
	file: string
	/** head 裡實際上已軟刪除。 */
	deleted: boolean
	status: NodeChangeStatus
	/** 引用它的一方受影響（D147、D247）：`unchanged` 以外都是。 */
	affectsReferrers: boolean
	/** `notes` 改了（D147：只改它不影響引用方）。 */
	notesChanged: boolean
	/** 內嵌節點從另一個資源搬過來（ID 不變）：原本所在的資源 ID。 */
	movedFrom?: string
	/** 種類改了（Rule 和 Clause 互轉）：原本的種類。 */
	previousKind?: string
	/** 這個資源裡內嵌節點的相對順序改了（D254：不影響引用方）。 */
	reordered: boolean
	digests: Readonly<{ base: string | null; head: string | null }>
}>

export type SemanticDiff = Readonly<{ nodes: readonly NodeChange[] }>

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** 每個有內嵌節點的資源（依 ID）裡內嵌節點 ID 的順序。 */
function embeddedOrder(index: DerivedIndex, policy: ImpactPolicy): ReadonlyMap<string, readonly string[]> {
	const result = new Map<string, readonly string[]>()
	for (const resource of index.resources) {
		const field = policy.embeddedFields[resource.kind]
		const list = field === undefined ? undefined : resource.data[field]
		if (!Array.isArray(list)) continue
		result.set(resource.id, list.flatMap(item => isRecord(item) && typeof item.id === 'string' ? [item.id] : []))
	}
	return result
}

/** 兩邊都有的節點，相對順序是否改變（新增、刪掉的不算：只看共同的節點）。 */
function reorderedBetween(before: readonly string[] | undefined, after: readonly string[] | undefined): boolean {
	if (!before || !after) return false
	const common = new Set(before.filter(id => after.includes(id)))
	const a = before.filter(id => common.has(id))
	const b = after.filter(id => common.has(id))
	return a.some((id, position) => b[position] !== id)
}

/** base 和 head 兩份索引的語意 diff（見檔頭）。 */
export function semanticDiff(base: DerivedIndex, head: DerivedIndex, policy: ImpactPolicy): SemanticDiff {
	const before = nodeDigests(base, policy)
	const after = nodeDigests(head, policy)
	const orderBefore = embeddedOrder(base, policy)
	const orderAfter = embeddedOrder(head, policy)
	const changes: NodeChange[] = []
	for (const id of new Set([...before.keys(), ...after.keys()])) {
		const old = before.get(id)
		const now = after.get(id)
		const shown = (now ?? old)!
		let status: NodeChangeStatus
		if (!old) status = 'added'
		else if (!now) status = 'removed'
		else if (old.deleted !== now.deleted) status = now.deleted ? 'deleted' : 'restored'
		else status = old.digest === now.digest ? 'unchanged' : 'modified'
		const notesChanged = old !== undefined && now !== undefined && old.notesDigest !== now.notesDigest
		const movedFrom = old?.embedded && now?.embedded && old.owner !== now.owner ? old.owner : undefined
		const previousKind = old && now && old.kind !== now.kind ? old.kind : undefined
		const reordered = !shown.embedded && reorderedBetween(orderBefore.get(id), orderAfter.get(id))
		if (status === 'unchanged' && !notesChanged && movedFrom === undefined && !reordered) continue
		changes.push(Object.freeze({
			id,
			kind: shown.kind,
			embedded: shown.embedded,
			...(shown.owner === undefined ? {} : { owner: shown.owner }),
			file: shown.file,
			deleted: now?.deleted ?? false,
			status,
			affectsReferrers: status !== 'unchanged',
			notesChanged,
			...(movedFrom === undefined ? {} : { movedFrom }),
			...(previousKind === undefined ? {} : { previousKind }),
			reordered,
			digests: { base: old?.digest ?? null, head: now?.digest ?? null },
		}))
	}
	changes.sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.id, b.id))
	return { nodes: changes }
}
