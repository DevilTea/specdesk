import type { DerivedIndex, IndexedNode, IndexedReference } from '../derived-index/index'
import type { ImpactPolicy } from './semantic-diff'

/**
 * Change Impact（P1-13；21 §5，D95、D147、D165、D247）：從改過的節點出發，沿衍生索引（P1-04）的反向查詢列出受影響的另一端。
 *
 * **誰算受影響**（D147）：引用被改節點的一方，關聯（21 §3）和結構性引用（21 §2）都算。
 *
 * - 以節點為單位（D247）：引用 Rule 的一方只在那條 Rule 改了時受影響；引用 Feature 本身的一方只在 Feature 自己的欄位改了時受影響
 *   （改過的節點由語意 diff 決定，`semantic-diff.ts`）。受影響的也是節點：Clause 的 `constrains` 讓那個 Clause 受影響，不是整個 Contract。
 * - 兩個方向都算的關係（`governedBy`）：被改的節點持有這種引用時，目標也受影響（「Rule 改了，後端也要知道」）；這次拿掉的、或持有它的
 *   節點整個不見了的，原本的目標也受影響（給 `base` 時從 base 的索引找，21 §5〔推得：D147〕）。
 * - 不算：`derivedFrom`（只記來源）；主題、草圖不會受影響（不是權威內容）。被改的節點本身不列為受影響（它在 diff 裡）。
 * - 引用方用 head（變更集現在的內容）的索引找：引用存在來源資源上（21 §1），這個變更集拿掉的引用代表來源也在這個變更集裡改過，
 *   照核准規則處理。已軟刪除的引用方照樣列出，標 `deleted`，由影響確認（P1-14）決定怎麼呈現。
 *
 * 第 1 階段的來源到目前為止是 `motivates`、`demonstrates`、`constrains` 三種關聯和決策表條件 → Lifecycle 的結構性引用；之後的
 * 引用（P1-05 的 `{{ref}}`、P1-18 的錨點、P1-21 的 `eventPath`、範例資料、P1-09 的 `derivedFrom`）由各自的 contributor 加進索引，
 * 這裡不用改：只看索引裡的引用和 {@link ImpactPolicy}。Lifecycle 的行為差異（P1-24）附加在 Impact 上，不縮小範圍（D243）。
 *
 * 成本：每個被改的節點查一次反向索引（O(被改的節點數 × 每個節點的引用數)），索引本身照 Git tree 快取。
 */

export type ImpactVia = Readonly<{
	/** 造成影響的被改節點。 */
	changed: string
	relation: string
	category: IndexedReference['category']
	/** 引用存放的檔案和位置。 */
	file: string
	path: string
	/** `referrer`：受影響的一方引用了被改的節點；`target`：被改的節點用兩個方向都算的關係引用了受影響的一方（`governedBy`）。 */
	direction: 'referrer' | 'target'
	/** 引用只在 base 裡（這次被拿掉，或持有它的節點整個不見了）：`file`、`path` 是 base 裡的位置。 */
	removed?: true
}>

export type AffectedNode = Readonly<{
	id: string
	kind: string
	embedded: boolean
	owner?: string
	file: string
	/** 內容分類（影響確認串依分類開，27 §3.1）；內嵌節點用所在資源的種類算。 */
	category: string | null
	/** 已軟刪除（內嵌節點包括所在的資源已軟刪除）。 */
	deleted: boolean
	/**
	 * 這個節點自己也在這個變更集裡改過（D149：「這個變更集也改到它」，以節點為單位，D247）：照核准規則，只改 notes、順序或位置也算
	 * （21 §5〔推得〕）。由呼叫端給（語意 diff 列出的所有節點）。
	 */
	changed: boolean
	via: readonly ImpactVia[]
}>

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/**
 * `sources` 是改過的節點（或呼叫端想先查的節點）；`changed` 是這個變更集裡改過的節點（標在受影響的節點上）；`base` 是比較的基準
 * 的索引（找這次拿掉的 `governedBy`）。回傳受影響的
 * 節點，依檔案、ID 排序；每一筆列出所有造成影響的引用（依被改的節點、檔案、位置排序）。
 */
export function computeImpact(head: DerivedIndex, sources: Iterable<string>, policy: ImpactPolicy, changed: ReadonlySet<string> = new Set(), base?: DerivedIndex): readonly AffectedNode[] {
	const affected = new Map<string, { node: IndexedNode; via: ImpactVia[] }>()
	const kindOf = (id: string) => (head.resolve(id).find(node => !node.embedded) ?? head.resolve(id)[0])?.kind
	const counts = (node: IndexedNode) => !policy.unaffectedKinds.includes(node.kind) && !(node.owner !== undefined && policy.unaffectedKinds.includes(kindOf(node.owner) ?? ''))
	const add = (node: IndexedNode, via: ImpactVia) => {
		const entry = affected.get(node.id)
		if (entry) entry.via.push(via)
		else affected.set(node.id, { node, via: [via] })
	}
	const sourceIds = new Set(sources)
	for (const source of sourceIds) {
		for (const reference of head.referencesTo(source)) {
			if (policy.excludedRelations.includes(reference.relation) || reference.source.id === source) continue
			const node = head.resolve(reference.source.id).find(item => item.file === reference.file)
			if (!node || !counts(node)) continue
			add(node, { changed: source, relation: reference.relation, category: reference.category, file: reference.file, path: reference.path, direction: 'referrer' })
		}
		// 兩個方向都算的關係：head 裡被改的節點持有的，加上 base 裡持有、這次被拿掉的（或持有它的節點整個不見了），原本的目標也要知道
		// （21 §5〔推得：D147〕）。
		const held = head.referencesFrom(source).filter(reference => policy.bidirectionalRelations.includes(reference.relation))
		const dropped = (base?.referencesFrom(source) ?? []).filter(reference => policy.bidirectionalRelations.includes(reference.relation) && !held.some(item => item.relation === reference.relation && item.target === reference.target))
		for (const [reference, previous] of [...held.map(item => [item, false] as const), ...dropped.map(item => [item, true] as const)]) {
			if (reference.target === source) continue
			const node = head.resolve(reference.target).find(item => !item.embedded) ?? head.resolve(reference.target)[0]
			// 目標不存在時沒有東西受影響（引用本身是驗證的 error，D110）。
			if (!node || !counts(node)) continue
			add(node, { changed: source, relation: reference.relation, category: reference.category, file: reference.file, path: reference.path, direction: 'target', ...(previous ? { removed: true as const } : {}) })
		}
	}
	return [...affected.values()]
		.map(({ node, via }) => Object.freeze({
			id: node.id,
			kind: node.kind,
			embedded: node.embedded,
			...(node.owner === undefined ? {} : { owner: node.owner }),
			file: node.file,
			category: policy.categoryOf(node.owner === undefined ? node.kind : kindOf(node.owner) ?? node.kind),
			deleted: node.deleted,
			changed: changed.has(node.id),
			via: via.sort((a, b) => compareCodeUnits(a.changed, b.changed) || compareCodeUnits(a.file, b.file) || compareCodeUnits(a.path, b.path)),
		}))
		.sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.id, b.id))
}
