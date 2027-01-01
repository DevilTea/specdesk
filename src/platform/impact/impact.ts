import type { DerivedIndex, IndexedNode, IndexedReference } from '../derived-index/index'
import type { EmbeddedUnit, ImpactPolicy } from './semantic-diff'

/**
 * Change Impact（P1-13；21 §5，D95、D147、D165、D247）：從改過的節點出發，沿衍生索引（P1-04）的反向查詢列出受影響的另一端。
 *
 * **誰算受影響**（D147）：引用被改節點的一方，關聯（21 §3）和結構性引用（21 §2）都算。
 *
 * - 以節點為單位（D321 之後就是資源）：引用 Rule 的一方只在那條 Rule 改了時受影響；引用 Feature 本身的一方只在 Feature 自己的欄位
 *   改了時受影響（改過的節點由語意 diff 決定，`semantic-diff.ts`）。
 * - 兩個方向都算的關係（`governedBy`）：被改的節點持有這種引用時，目標也受影響（「Rule 改了，後端也要知道」）；這次拿掉的、或持有它的
 *   節點整個不見了的，原本的目標也受影響（給 `base` 時從 base 的索引找，21 §5〔推得：D147〕）。
 * - 只改了一部分、只影響某些引用方的（產品是名詞的 `initial`，{@link ImpactPolicy.affectedReferences}）：只列那些引用方；沒有 `base` 時不知道改了什麼，照舊全列。
 * - 不算：`derivedFrom`（只記來源）；主題、草圖不會受影響（不是權威內容）。被改的節點本身不列為受影響（它在 diff 裡）。
 * - 引用方用 head（變更集現在的內容）的索引找：引用存在來源資源上（21 §1），這個變更集拿掉的引用代表來源也在這個變更集裡改過，
 *   照核准規則處理。已軟刪除的引用方照樣列出，標 `deleted`，由影響確認（P1-14）決定怎麼呈現。
 *
 * 第 1 階段的來源到目前為止是 `motivates`、`demonstrates`、`constrains` 三種關聯和決策表條件 → Lifecycle 的結構性引用；之後的
 * 引用（F-03 片段陣列的引用、P1-18 的錨點、P1-21 的 `eventPath`、範例資料、P1-09 的 `derivedFrom`）由各自的 contributor 加進索引，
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
	/** 沒有引用、也沒有沿依賴讀到，只是會影響結論（17 §9.3：主張走狀態時會影響它的操作、名詞和 Lifecycle）；畫面預設收起來。 */
	indirect?: true
	/** 引用只在 base 裡（這次被拿掉，或持有它的節點整個不見了）：`file`、`path` 是 base 裡的位置。 */
	removed?: true
}>

export type AffectedNode = Readonly<{
	id: string
	kind: string
	file: string
	/** 內容分類（影響確認串依分類開，27 §3.1）。 */
	category: string | null
	/** 實際上已軟刪除（Rule 包括所屬的 Feature 已軟刪除）。 */
	deleted: boolean
	/**
	 * 這個節點自己也在這個變更集裡改過（D149：「這個變更集也改到它」）：照核准規則，只改 notes、順序或位置也算
	 * （21 §5〔推得〕）。由呼叫端給（語意 diff 列出的所有節點）。
	 */
	changed: boolean
	/** 例子列（W-03f，21 §5〔共識：D357〕）：持有它的 Scenario；Impact 以列為單位，列出受影響的列和它的 Scenario。 */
	holder?: string
	/** 每一筆原因都是間接的（{@link ImpactVia.indirect}）。 */
	indirect?: true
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
	const affected = new Map<string, { node: IndexedNode & Readonly<{ holder?: string }>; via: ImpactVia[] }>()
	const counts = (node: IndexedNode) => !policy.unaffectedKinds.includes(node.kind)
	/** 內嵌元素的節點（例子列，D357）：種類、檔案和刪除狀態跟著持有它的資源。 */
	const unitNode = (holder: IndexedNode, unit: EmbeddedUnit): IndexedNode & Readonly<{ holder: string }> => ({ id: unit.id, kind: unit.kind, deleted: holder.deleted, file: holder.file, holder: unit.holder })
	const add = (node: IndexedNode & Readonly<{ holder?: string }>, via: ImpactVia) => {
		const entry = affected.get(node.id)
		if (entry) entry.via.push(via)
		else affected.set(node.id, { node, via: [via] })
	}
	const sourceIds = new Set(sources)
	for (const source of sourceIds) {
		// 引用這個資源本身、或它裡面的內嵌元素（公式、Predicate、名詞的欄位和 enum 值，W-03d：節點粒度是資源，D147、D321）的一方。
		const targets = [source, ...head.elementsIn(source).map(element => element.id), ...(base?.elementsIn(source) ?? []).map(element => element.id)]
		const references = [...new Set(targets)].flatMap(target => head.referencesTo(target))
		const counted = base && policy.affectedReferences?.(head, base, source)
		for (const reference of references) {
			if (counted && !counted(reference)) continue
			if (policy.excludedRelations.includes(reference.relation) || reference.source.id === source) continue
			const node = head.resolve(reference.source.id).find(item => item.file === reference.file)
			if (!node || !counts(node)) continue
			// 引用存在例子列裡時（列的值引用範例資料），受影響的是那一列（D357）。
			const unit = policy.referrerUnit?.(head, reference)
			add(unit ? unitNode(node, unit) : node, { changed: source, relation: reference.relation, category: reference.category, file: reference.file, path: reference.path, direction: 'referrer' })
		}
		// 兩個方向都算的關係：head 裡被改的節點持有的，加上 base 裡持有、這次被拿掉的（或持有它的節點整個不見了），原本的目標也要知道
		// （21 §5〔推得：D147〕）。
		const held = head.referencesFrom(source).filter(reference => policy.bidirectionalRelations.includes(reference.relation))
		const dropped = (base?.referencesFrom(source) ?? []).filter(reference => policy.bidirectionalRelations.includes(reference.relation) && !held.some(item => item.relation === reference.relation && item.target === reference.target))
		for (const [reference, previous] of [...held.map(item => [item, false] as const), ...dropped.map(item => [item, true] as const)]) {
			if (reference.target === source) continue
			const node = head.resolve(reference.target)[0]
			// 目標不存在時沒有東西受影響（引用本身是驗證的 error，D110）。
			if (!node || !counts(node)) continue
			add(node, { changed: source, relation: reference.relation, category: reference.category, file: reference.file, path: reference.path, direction: 'target', ...(previous ? { removed: true as const } : {}) })
		}
	}
	// 值的語意改變沿依賴遞移（21 §5〔共識：D330〕）：產品的規則在 policy（W-03d 的公式和 Predicate）。
	for (const extra of policy.dependents?.(head, base, sourceIds) ?? []) {
		if (extra.affected === extra.changed) continue
		const holder = head.resolve(extra.unit?.holder ?? extra.affected).find(item => item.file === extra.file)
		if (!holder || !counts(holder)) continue
		const node = extra.unit ? unitNode(holder, extra.unit) : holder
		// 已經因為同一個被改的資源直接受影響的一方，不再另外列遞移的理由。
		const entry = affected.get(node.id)
		if (entry?.via.some(via => via.changed === extra.changed && (via.relation !== extra.relation || via.path === extra.path))) continue
		add(node, { changed: extra.changed, relation: extra.relation, category: 'structural', file: extra.file, path: extra.path, direction: 'referrer', ...(extra.indirect ? { indirect: true as const } : {}) })
	}
	return [...affected.values()]
		.map(({ node, via }) => Object.freeze({
			id: node.id,
			kind: node.kind,
			file: node.file,
			category: policy.categoryOf(node.kind),
			deleted: node.deleted,
			changed: changed.has(node.id),
			...(node.holder === undefined ? {} : { holder: node.holder }),
			...(via.every(item => item.indirect) ? { indirect: true as const } : {}),
			via: via.sort((a, b) => compareCodeUnits(a.changed, b.changed) || compareCodeUnits(a.file, b.file) || compareCodeUnits(a.path, b.path)),
		}))
		.sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.id, b.id))
}
