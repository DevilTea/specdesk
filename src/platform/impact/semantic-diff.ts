import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord, type JsonObject } from '../../domain/validation'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import type { DerivedIndex, IndexedNode, IndexedReference, IndexedResource } from '../derived-index/index'

/**
 * 語意 diff 和節點的 digest（P1-13、F-01；21 §5，D147、D254、D271、D321）。
 *
 * **節點和身分**：比對的單位是衍生索引（P1-04）的節點，以內部 ID 認：每個集合資源（Story、Feature、Rule、Scenario、Lifecycle，
 * 和之後登記的集合）和每個 Asset。D321 之後 Rule 是自己的資源，節點粒度就是資源粒度。ID 由工具配發、不會變（D134），所以搬到另一個
 * Feature 的 Rule（ID 不變、只改 `parent`）還是同一個節點。
 *
 * **digest**（{@link nodeDigests}）：每個節點一個 `sha256:<hex>`，是下面這份內容的 canonical JSON（`canonical-json.ts`）的雜湊：
 *
 * | 節點 | 內容 |
 * | --- | --- |
 * | 集合資源 | 種類、實際的刪除狀態（Rule 包括所屬的 Feature 已軟刪除）、檔案內容去掉 `id`、刪除標記、`notes`、顯示提示、只記來源的欄位和位置欄位（Rule 的 `parent`、`rank`） |
 * | Asset | 種類、刪除狀態、`asset.json` 的中繼資料（`name`、`mediaType`、`size`、`digest`）；替換內容一定改到 `digest`（D154） |
 * | 讀不懂的檔案 | 只有種類和「讀不懂」：merge 本來就被擋（D110），兩邊都讀不懂時當成沒改 |
 *
 * - `notes` 不屬於規格（D69），只改它不讓引用方受影響（D147），所以不算進 digest；另外記一份 `notes` 的雜湊，diff 才看得出「只改了
 *   `notes`」。
 * - 顯示提示（{@link ImpactPolicy.hintFields}，產品是 `keyScenarios`、`decisionTableExample`）比照 `notes`，不算進 digest（D440、D460）；各記一份雜湊，diff 在
 *   `hintsChanged` 列出改了哪幾個，不算進 `notesChanged`（D534）。
 * - 只記來源的欄位（{@link ImpactPolicy.sourceFields}，產品是 `derivedFrom`）也不算進 digest：只改它不是修改（D271，和 notes、順序一樣），
 *   另外記一份雜湊，diff 標成 `sourceChanged`。檔案改了照樣要核准（核准看檔案，不看 digest）。
 * - 位置欄位（{@link ImpactPolicy.positionFields}，產品是 Rule 的 `parent`、`rank`）不算進 digest：只改 `rank` 不讓引用方受影響
 *   （D254、D321），搬到另一個 Feature 只改 `parent`，內容不變，照樣不算修改（21 §5〔推得：D147、D247、D321〕）。diff 另外標出
 *   `movedFrom`（原本的 `parent`）和 `reordered`（從 base 的順序變成 head 的順序最少要搬的那幾條，見 {@link relativelyReordered}；只改鍵、順序沒變不列）。Feature 不因為 Rule 的新增、刪除、搬移而改變
 *   （21 §5）。
 * - 關係目標的清單是集合（21 §5〔推得：D147、D247、D254〕）：算 digest 之前先排序，只換順序不算修改。關聯（`motivates`、
 *   `demonstrates`、`constrains`）一律如此；結構性引用的清單要在 {@link ImpactPolicy.unorderedStructuralRelations} 登記（例如範例
 *   資料的引用），因為有些結構性引用的順序有意義（例如決策表的條件）。操作的清單（`params`、`changes`、`returns`、`choices`、`events`）由 {@link ImpactPolicy.digestContent} 拿掉沒有意義的順序（D516）。
 * - 其他任何欄位改了都算（D147：改動者不能宣告「不影響下游」），包括 title、敘述這類用語欄位（21 §5〔推得：D147、D243〕）和 Asset 的
 *   名稱〔推得：D147、D154〕。
 * - 同一個 ID 有好幾個節點時（繞過服務的檔案，20 §7），digest 是每一份的 digest 排序後再雜湊；驗證本來就擋 merge。
 * - 交接的 pin（`pinned.resources` 每個節點一筆，18 §2.1、D321）用 {@link pinDigests}：Rule 和其他資源用這裡的 digest（Rule 的 digest
 *   不含 `notes`、`derivedFrom`、`rank`、`parent`，18 §2.1〔推得：D281、D254、D321〕）；Lifecycle 例外，用 18 §2.1 行為投影的 digest（{@link ImpactPolicy.pinDigestOf}，D323、D339），所以只改說明或 `key` 會讓引用方受影響
 *   （D147 只排除 notes），但不會讓交接過期（21 §5〔推得〕）。
 * - 每份索引的結果快取起來（{@link nodeDigests}；索引照 Git tree 快取，所以同一個 base 不重算）。
 *
 * **diff**（{@link semanticDiff}）：兩份索引（base、head）的節點逐一比對 digest。只列出有差別的節點，每一筆的 `status`：
 *
 * | status | 意思 | 引用方受影響 |
 * | --- | --- | --- |
 * | `added` | head 有、base 沒有 | 是 |
 * | `removed` | base 有、head 整個不見（不是軟刪除；merge 會擋，21 §4） | 是 |
 * | `deleted`、`restored` | 實際的刪除狀態改變（D58；Feature 軟刪除時它的 Rule 也算） | 是 |
 * | `modified` | digest 改變 | 是 |
 * | `unchanged` | digest 相同，只改了 `notes`、顯示提示、來源（`derivedFrom`）、位置或順序（`notesChanged`、`hintsChanged`、`sourceChanged`、`movedFrom`、`reordered`） | 否 |
 *
 * Feature 的位置（11 §6「章」〔共識：D460〕）比照 Rule：`chapter` 是上層（沒有章是「未分章」，也是一組），`rank` 是排序鍵；搬章標 `movedFrom`
 * （原本的章，從未分章搬來是 `null`），重排標 `reordered`（owner 2026-12-19 決定「比照 Rule 列出來」，D477）。
 *
 * 單檔的文件資源（衍生索引的 `documents`，產品是章的清單 `semantic/chapters.json`）不是節點，另外各列一筆（`id`、`kind` 都是文件的種類）：內容不同就是
 * `added`、`removed` 或 `modified`，`affectsReferrers` 是 false（章的清單改了不讓任何 Feature 受影響，D460 第 (4) 點）；改了什麼由
 * {@link ImpactPolicy.documentChange} 補上（產品是 `chapterChanges`）。
 *
 * 結果依檔案、ID 排序，同樣的兩份內容一定得到同樣的結果。成本是兩份索引的節點各走一遍（O(節點數)）。
 */

/** Impact 和語意 diff 的產品規則（`src/product/workspace-impact.ts`）。 */
export type ImpactPolicy = Readonly<{
	/**
	 * 資源種類 → 位置欄位（不算進 digest，D254、D321）：`parent` 是在哪個上層資源（改了是搬移，diff 標 `movedFrom`），`order` 是同一個
	 * 上層裡的排序鍵（和兄弟的相對順序改了是重排，diff 標 `reordered`）。
	 */
	positionFields: Readonly<Partial<Record<string, PositionField>>>
	/** 每個節點都不算進 digest 的欄位（D147 的 `notes`）。 */
	ignoredFields: readonly string[]
	/** 顯示提示的欄位（D440、D460）→ diff 的 `hintsChanged` 裡的名稱（D534；舊欄位和取代它的欄位同名）：不算進 digest。 */
	hintFields?: Readonly<Record<string, string>>
	/** 不讓來源受影響的關係（D147 的 `derivedFrom`）。 */
	excludedRelations: readonly string[]
	/** 兩個方向都算的關係（D147 的 `governedBy`）：來源改了，目標也受影響。 */
	bidirectionalRelations: readonly string[]
	/** 從不算受影響的資源種類（D147：主題、草圖不是權威內容）。 */
	unaffectedKinds: readonly string[]
	/** 資源種類的內容分類（影響確認串依分類開，27 §3.1）；沒有分類（例如 Asset，D154）是 null。 */
	categoryOf: (kind: string) => string | null
	/**
	 * 目標清單是集合、順序沒有意義的結構性引用（例如範例資料的引用清單）。關聯（21 §3）的目標清單一律是集合，不必列在這裡
	 * （21 §5〔推得：D147、D247、D254〕）。排序的是引用位置裡最後一個索引所在的那一層陣列：字串陣列（例如 `/fixtures/2`）依字串排序，
	 * 物件陣列（例如錨點 `/anchors/2/lifecycleId`，P1-18）依每一筆的 canonical JSON 排序；陣列裡混了字串和物件以外的值時不排序，照原本
	 * 的順序算 digest。
	 */
	unorderedStructuralRelations?: readonly string[]
	/**
	 * 交接 pin 用的 digest 和 Impact 不同的種類（Lifecycle：行為投影的 digest，18 §2.1、D323）：回傳 undefined 時用 Impact 的 digest。`data` 是資源的
	 * 內容（不含 `id`、刪除標記）。
	 */
	pinDigestOf?: (kind: string, data: JsonObject) => string | undefined
	/**
	 * 只記來源、不算修改的欄位（D271 的 `derivedFrom`）：不算進 digest，另外記雜湊（`sourceDigest`），diff 標成 `sourceChanged`。
	 */
	sourceFields?: readonly string[]
	/**
	 * 值的語意改變沿依賴遞移（21 §5〔共識：D330〕，W-03d）：被改的資源（`base` 是比較的基準，沒有時是改之前先查）讓哪些資源遞移地受影響。
	 * 回傳受影響的資源、造成影響的被改資源和位置；直接引用的一方照常由反向查詢列出。
	 */
	dependents?: (head: DerivedIndex, base: DerivedIndex | undefined, sources: ReadonlySet<string>) => readonly Readonly<{ affected: string; file: string; path: string; changed: string; relation: string; unit?: EmbeddedUnit }>[]
	/**
	 * 被改的節點只有一部分的引用方受影響時（17 §9.3：名詞只改了 `initial`，只影響讀它的主張），回傳判斷一筆引用算不算的函式；沒有這種限制時是 undefined。要有 `base` 才看得出改了什麼。
	 */
	affectedReferences?: (head: DerivedIndex, base: DerivedIndex, source: string) => ((reference: IndexedReference) => boolean) | undefined
	/**
	 * 資源裡另外當成節點比對的內嵌元素（W-03f：Scenario 的例子列，21 §5〔共識：D357〕）：每一個是自己的節點（`holder` 是持有它的資源），有自己的 digest，
	 * 在 diff、D149、D152 和交接的 pin 裡以它為單位。`digestContent` 拿掉資源 digest 裡屬於這些元素的部分（Scenario 的 digest 不含 `examples.rows`）。
	 */
	embeddedNodes?: (kind: string, data: JsonObject) => readonly Readonly<{ id: string; kind: string; content: unknown }>[]
	digestContent?: (kind: string, content: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>
	/**
	 * 引用存在內嵌元素裡時，受影響的是那個元素（W-03f：例子列的值引用範例資料、enum 值，21 §5〔共識：D357〕「Impact 列出受影響的列和它的 Scenario」）。
	 * 回傳 undefined 時受影響的是持有引用的資源。
	 */
	referrerUnit?: (index: DerivedIndex, reference: Readonly<{ file: string; path: string; source: Readonly<{ id: string; kind: string }> }>) => EmbeddedUnit | undefined
	/** 文件資源（見檔頭）改了什麼，合進 diff 的那一筆；`base`、`head` 是兩邊的內容（沒有那個檔案時是 undefined）。 */
	documentChange?: (kind: string, base: JsonObject | undefined, head: JsonObject | undefined) => Readonly<Record<string, unknown>>
}>

/**
 * 一種資源的位置欄位（{@link ImpactPolicy.positionFields}）。`optionalParent`：沒有上層也是一組（Feature 的「未分章」），進出這一組也算搬移，
 * 從那一組搬出來的 `movedFrom` 是 `null`。`unrankedFirst`：沒有排序鍵的排在組的最前面（D460 之前寫的 Feature，D477），否則排在最後（Rule）。
 * `unrankedFirst` 是暫時的相容（D477）：移除條件見 docs/plan/spec-migration-record.md §4.8 的相容清單，產品不再用時拿掉這個選項。
 */
export type PositionField = Readonly<{ parent: string; order: string; optionalParent?: true; unrankedFirst?: true }>

/** 當成節點的內嵌元素（W-03f 的例子列）：自己的 ID、種類和持有它的資源。 */
export type EmbeddedUnit = Readonly<{ id: string; kind: string; holder: string }>

/** 一個節點在一份索引裡的狀態。 */
export type NodeState = Readonly<{
	id: string
	kind: string
	file: string
	/** 實際上已軟刪除（Rule 包括所屬的 Feature 已軟刪除）。 */
	deleted: boolean
	/** 位置欄位的值（{@link ImpactPolicy.positionFields}；Rule 的 `parent`、`rank`）。 */
	parent?: string
	order?: string
	/** Impact 用的 digest（不含 `notes`、只記來源的欄位、位置）。 */
	digest: string
	/** `notes` 的雜湊（只用來看出「只改了 `notes`」）。 */
	notesDigest: string
	/** 每個顯示提示（{@link ImpactPolicy.hintFields}）的雜湊；沒有寫的不列。 */
	hintDigests?: Readonly<Record<string, string>>
	/** 只記來源的欄位（{@link ImpactPolicy.sourceFields}）的雜湊（只用來看出「只改了來源」，D271）。 */
	sourceDigest: string
	/** 同一個 ID 有好幾個節點（繞過服務的檔案）。 */
	duplicate: boolean
	/** 內嵌元素的節點（{@link ImpactPolicy.embeddedNodes}）：持有它的資源。 */
	holder?: string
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

/**
 * 節點持有的、目標清單是集合的引用所在的陣列（相對於節點內容的 pointer，例如 `/demonstrates`、Rule 的 `/constrains`）：關聯一律是，
 * 結構性引用照 {@link ImpactPolicy.unorderedStructuralRelations}。陣列是引用位置裡最後一個索引之前的部分（`/demonstrates/0` →
 * `/demonstrates`，`/anchors/2/lifecycleId` → `/anchors`）。
 */
function unorderedLists(index: DerivedIndex, node: IndexedNode, policy: ImpactPolicy): readonly string[] {
	const lists = new Set<string>()
	for (const reference of index.referencesFrom(node.id)) {
		if (reference.file !== node.file) continue
		if (reference.category !== 'relation' && !(policy.unorderedStructuralRelations ?? []).includes(reference.relation)) continue
		const segments = reference.path.split('/').slice(1)
		const last = segments.findLastIndex(segment => /^\d+$/u.test(segment))
		if (last > 0) lists.add(`/${segments.slice(0, last).join('/')}`)
	}
	return [...lists]
}

/** 陣列當成集合排序：字串依字串，物件依 canonical JSON；混了其他值時不排序。 */
function sortedSet(value: unknown): unknown {
	if (!Array.isArray(value)) return value
	if (value.every(item => typeof item === 'string')) return [...value].sort()
	if (value.every(item => isRecord(item))) return value.map(item => [canonicalJsonStringify(item), item] as const).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).map(([, item]) => item)
	return value
}

/** 把 `pointers` 指到的陣列當成集合排序（{@link sortedSet}；只複製路徑上的物件，不改原本的內容）。 */
function sortLists(content: Readonly<Record<string, unknown>>, pointers: readonly string[]): Readonly<Record<string, unknown>> {
	let result = content
	for (const pointer of pointers) {
		const segments = pointer.split('/').slice(1)
		const replace = (value: unknown, depth: number): unknown => {
			if (depth === segments.length) return sortedSet(value)
			if (!isRecord(value) || !Object.hasOwn(value, segments[depth]!)) return value
			return { ...value, [segments[depth]!]: replace(value[segments[depth]!], depth + 1) }
		}
		result = replace(result, 0) as Readonly<Record<string, unknown>>
	}
	return result
}

/** 節點寫了的顯示提示，每個名稱一份雜湊（好幾個欄位同名時合在一起）。 */
function hintDigestsOf(content: Readonly<Record<string, unknown>>, fields: Readonly<Record<string, string>>): Pick<NodeState, 'hintDigests'> {
	const names = new Set(Object.entries(fields).flatMap(([field, name]) => Object.hasOwn(content, field) ? [name] : []))
	return names.size === 0 ? {} : { hintDigests: Object.fromEntries([...names].map(name => [name, sha256(canonicalJsonStringify(pick(content, Object.keys(fields).filter(field => fields[field] === name))))])) }
}

/** 同一個 ID 有好幾個節點時，每個顯示提示的雜湊合成一份。 */
function mergedHintDigests(states: readonly Pick<NodeState, 'hintDigests'>[]): Pick<NodeState, 'hintDigests'> {
	const names = new Set(states.flatMap(state => Object.keys(state.hintDigests ?? {})))
	return names.size === 0 ? {} : { hintDigests: Object.fromEntries([...names].map(name => [name, sha256(states.map(state => state.hintDigests?.[name] ?? '').sort().join('\n'))])) }
}

/** 兩邊不同的顯示提示的名稱，依字串排序。 */
function changedHints(old: NodeState, now: NodeState): readonly string[] {
	const [before, after] = [old.hintDigests ?? {}, now.hintDigests ?? {}]
	return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name]).sort()
}

function stateOf(node: IndexedNode, content: Readonly<Record<string, unknown>> | undefined, policy: ImpactPolicy, lists: readonly string[] = []): Omit<NodeState, 'duplicate'> {
	const base = { id: node.id, kind: node.kind, file: node.file, deleted: node.deleted }
	if (content === undefined) return { ...base, digest: sha256(canonicalJsonStringify({ kind: node.kind, unreadable: true })), notesDigest: sha256(''), sourceDigest: sha256('') }
	const position = policy.positionFields[node.kind]
	const drop = position ? [position.parent, position.order] : []
	const parent = position && typeof content[position.parent] === 'string' ? content[position.parent] as string : undefined
	const order = position && typeof content[position.order] === 'string' ? content[position.order] as string : undefined
	const sourceFields = policy.sourceFields ?? []
	const hintFields = policy.hintFields ?? {}
	const sorted = sortLists(policy.digestContent ? policy.digestContent(node.kind, content) : content, lists)
	return {
		...base,
		...(parent === undefined ? {} : { parent }),
		...(order === undefined ? {} : { order }),
		digest: sha256(canonicalJsonStringify({ kind: node.kind, deleted: node.deleted, content: omit(sorted, [...drop, ...policy.ignoredFields, ...Object.keys(hintFields), ...sourceFields]) })),
		notesDigest: sha256(canonicalJsonStringify(pick(content, policy.ignoredFields))),
		...hintDigestsOf(content, hintFields),
		sourceDigest: sha256(canonicalJsonStringify(pick(sorted, sourceFields))),
	}
}

/**
 * 一份索引裡每個節點的狀態和 digest（見檔頭的表）。交接的 pin（D247、18 §2.1）和 diff 共用。結果依 ID 查；同一個 ID 有好幾個節點時
 * 合成一筆（`duplicate`）。
 */
export function nodeDigests(index: DerivedIndex, policy: ImpactPolicy): ReadonlyMap<string, NodeState> {
	let byPolicy = digestCache.get(index)
	if (!byPolicy) digestCache.set(index, byPolicy = new Map())
	let found = byPolicy.get(policy)
	if (!found) byPolicy.set(policy, found = computeDigests(index, policy))
	return found
}

/** 索引 → 規則 → digest（索引不再被引用時一起回收）。 */
const digestCache = new WeakMap<DerivedIndex, Map<ImpactPolicy, ReadonlyMap<string, NodeState>>>()

/**
 * 交接 pin 用的節點 digest（18 §2.1、D321）：Rule 和其他資源用 {@link nodeDigests} 的 digest；{@link ImpactPolicy.pinDigestOf} 給了
 * 值的種類（Lifecycle：行為投影的 digest）用它。讀不懂的資源用 Impact 的 digest（「讀不懂」的標記）。
 */
export function pinDigests(index: DerivedIndex, policy: ImpactPolicy): ReadonlyMap<string, string> {
	const resources = new Map(index.resources.map(resource => [resource.id, resource]))
	const result = new Map<string, string>()
	for (const [id, state] of nodeDigests(index, policy)) {
		const resource = state.duplicate ? undefined : resources.get(id)
		result.set(id, (resource && resource.kind === state.kind ? policy.pinDigestOf?.(resource.kind, resource.data) : undefined) ?? state.digest)
	}
	return result
}

/**
 * 一個節點的 {@link pinDigests}（不在索引裡時是 undefined），和 {@link pinDigests} 的結果相同（P1-10 每則留言記下錨點的 digest）。
 * 每個節點的狀態照樣由 {@link nodeDigests} 算（每份索引算一次、快取起來）；省下的是每次呼叫都重建整份 ID → pin digest 的對照表，
 * 以及對每個資源呼叫 {@link ImpactPolicy.pinDigestOf}。
 */
export function pinDigestOf(index: DerivedIndex, policy: ImpactPolicy, id: string): string | undefined {
	const state = nodeDigests(index, policy).get(id)
	if (!state) return undefined
	const resource = state.duplicate ? undefined : index.resources.findLast(item => item.id === id)
	return (resource && resource.kind === state.kind ? policy.pinDigestOf?.(resource.kind, resource.data) : undefined) ?? state.digest
}

function computeDigests(index: DerivedIndex, policy: ImpactPolicy): ReadonlyMap<string, NodeState> {
	const byFile = new Map<string, IndexedResource>(index.resources.map(resource => [resource.file, resource]))
	const result = new Map<string, NodeState>()
	for (const [id, nodes] of index.nodes) {
		const states = nodes.map((node) => {
			if (node.kind === ASSET_RESOURCE_KIND) {
				const asset = index.assets.get(id)
				return stateOf(node, asset && asset.file === node.file ? asset.data : undefined, policy)
			}
			return stateOf(node, byFile.get(node.file)?.data, policy, unorderedLists(index, node, policy))
		})
		const first = states[0]!
		result.set(id, states.length === 1
			? { ...first, duplicate: false }
			: { ...first, digest: sha256(states.map(state => state.digest).sort().join('\n')), notesDigest: sha256(states.map(state => state.notesDigest).sort().join('\n')), sourceDigest: sha256(states.map(state => state.sourceDigest).sort().join('\n')), ...mergedHintDigests(states), duplicate: true })
	}
	// 內嵌元素的節點（W-03f 的例子列，D357）：種類、持有它的資源、資源實際的刪除狀態和元素本身的內容。持有的資源換了（列 ID 帶到另一個 Scenario）也算修改。
	if (policy.embeddedNodes) {
		const embedded = new Map<string, NodeState[]>()
		for (const [id, nodes] of index.nodes) {
			for (const node of nodes) {
				const data = byFile.get(node.file)?.data
				if (!data || node.kind === ASSET_RESOURCE_KIND) continue
				for (const item of policy.embeddedNodes(node.kind, data)) {
					const digest = sha256(canonicalJsonStringify({ kind: item.kind, holder: id, deleted: node.deleted, content: item.content }))
					const state: NodeState = { id: item.id, kind: item.kind, file: node.file, deleted: node.deleted, holder: id, digest, notesDigest: sha256(''), sourceDigest: sha256(''), duplicate: false }
					embedded.set(item.id, [...(embedded.get(item.id) ?? []), state])
				}
			}
		}
		for (const [id, states] of embedded) {
			if (result.has(id)) continue
			const first = states[0]!
			result.set(id, states.length === 1 ? first : { ...first, digest: sha256(states.map(state => state.digest).sort().join('\n')), duplicate: true })
		}
	}
	return result
}

export type NodeChangeStatus = 'added' | 'removed' | 'deleted' | 'restored' | 'modified' | 'unchanged'

/** 語意 diff 的一筆：一個有差別的節點（head 的狀態；`removed` 是 base 的狀態）。 */
export type NodeChange = Readonly<{
	id: string
	kind: string
	file: string
	/** Rule 的 `parent`（head 的；`removed` 是 base 的）。 */
	parent?: string
	/** head 裡實際上已軟刪除。 */
	deleted: boolean
	status: NodeChangeStatus
	/** 引用它的一方受影響（D147、D247）：`unchanged` 以外都是。 */
	affectsReferrers: boolean
	/** `notes` 改了（D147：只改它不影響引用方）。顯示提示另外列在 {@link hintsChanged}（D534）。 */
	notesChanged: boolean
	/** 改了的顯示提示（`keyScenarios`、`decisionTableExample`；D534：只改它不影響引用方），依字串排序；沒改時不出現。 */
	hintsChanged?: readonly string[]
	/** 只記來源的欄位（`derivedFrom`）改了（D271：只改它不影響引用方）；沒改時不出現。 */
	sourceChanged?: true
	/**
	 * Rule 從另一個 Feature 搬過來（ID 不變，只改 `parent`；21 §5：不影響引用方）：原本的 `parent`。Feature 從另一章搬過來：原本的章，從未分章搬來是
	 * `null`（D460、D477）。
	 */
	movedFrom?: string | null
	/** 同一個 ID 的種類改了（繞過服務的檔案；merge 會擋，21 §4）：原本的種類。 */
	previousKind?: string
	/** 內嵌元素的節點（W-03f 的例子列，D357）：持有它的資源（head 的；`removed` 是 base 的）。 */
	holder?: string
	/** 從 base 的順序變成 head 的順序最少要搬的 Rule 之一（推定，見 `relativelyReordered`；D254、D321：只改 `rank` 不影響引用方）。 */
	reordered: boolean
	digests: Readonly<{ base: string | null; head: string | null }>
}>

export type SemanticDiff = Readonly<{ nodes: readonly NodeChange[] }>

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 位置的順序：排序鍵再依 ID（和 `rule-rank.ts` 的 `compareRules`、`compareFeatureRanks` 相同的規則；鍵的格式這裡不檢查）。沒有鍵的排在最後，
 * `unrankedFirst` 時排在最前面（這個參數是暫時的相容（D477）：移除條件見 docs/plan/spec-migration-record.md §4.8 的相容清單）。
 */
function compareOrder(a: Readonly<{ id: string; order?: string }>, b: Readonly<{ id: string; order?: string }>, unrankedFirst = false): number {
	if (a.order !== undefined && b.order !== undefined) return compareCodeUnits(a.order, b.order) || compareCodeUnits(a.id, b.id)
	if (a.order !== b.order) return (a.order === undefined) !== unrankedFirst ? 1 : -1
	return compareCodeUnits(a.id, b.id)
}

/** 位置的分組（同一種資源、同一個上層）：沒有位置欄位、或沒有上層而且不是 `optionalParent` 的不分組。 */
function groupKey(state: NodeState, policy: ImpactPolicy): string | undefined {
	const position = policy.positionFields[state.kind]
	if (!position || (state.parent === undefined && position.optionalParent !== true)) return undefined
	return `${state.kind}\u0000${state.parent ?? ''}`
}

/**
 * 重排了的節點（`reordered`）：最少要搬幾條 Rule，才能從 base 的順序變成 head 的順序（D254、D321）。同一個 `parent` 底下、兩邊都在的
 * 兄弟，照 head 的順序排出它們在 base 的位置，取最長的遞增子序列（LIS）當作「沒有動」的一群，其他的就是被搬的。長度相同的子序列有好幾個
 * 時，優先留下排序鍵沒改的 Rule，所以工具重新配發但相對順序沒變的同值鄰居不算重排，被搬的是鍵改了的那條。這是推定：同一個結果可能有
 * 不同的搬法（例如兩條互換），只列出其中一組最少的。兄弟的新增、刪除、搬入搬出本身不讓其他節點算重排；搬到另一個 Feature 是 `movedFrom`。
 */
function relativelyReordered(before: ReadonlyMap<string, NodeState>, after: ReadonlyMap<string, NodeState>, policy: ImpactPolicy): ReadonlySet<string> {
	const groups = (states: ReadonlyMap<string, NodeState>) => {
		const result = new Map<string, NodeState[]>()
		for (const state of states.values()) {
			const key = groupKey(state, policy)
			if (key === undefined) continue
			const other = (states === before ? after : before).get(state.id)
			if (other === undefined || groupKey(other, policy) !== key) continue
			const list = result.get(key)
			if (list) list.push(state)
			else result.set(key, [state])
		}
		return result
	}
	const reordered = new Set<string>()
	const oldGroups = groups(before)
	for (const [key, list] of groups(after)) {
		const unrankedFirst = policy.positionFields[list[0]!.kind]?.unrankedFirst === true
		const order = (a: NodeState, b: NodeState) => compareOrder(a, b, unrankedFirst)
		const oldPosition = new Map([...(oldGroups.get(key) ?? [])].sort(order).map((state, index) => [state.id, index]))
		const common = [...list].sort(order).filter(state => oldPosition.has(state.id))
		for (const id of movedByLis(common.map(state => ({ id: state.id, position: oldPosition.get(state.id)!, keyChanged: before.get(state.id)!.order !== state.order })))) reordered.add(id)
	}
	return reordered
}

/**
 * head 順序裡的每一項（`position` 是它在 base 的位置）：不在加權 LIS 裡的就是被搬的。權重是「項數優先，再來是鍵沒改的項數」，所以
 * 先求最少的被搬集合，同樣少時留下鍵沒改的。O(n²)，一個 Feature 的 Rule 數量用得起。
 */
function movedByLis(items: readonly Readonly<{ id: string; position: number; keyChanged: boolean }>[]): readonly string[] {
	const count = items.length
	if (count < 2) return []
	const weight = (item: typeof items[number]) => (count + 1) + (item.keyChanged ? 0 : 1)
	const best: number[] = []
	const previous: number[] = []
	for (let index = 0; index < count; index += 1) {
		best[index] = weight(items[index]!)
		previous[index] = -1
		for (let earlier = 0; earlier < index; earlier += 1) {
			if (items[earlier]!.position < items[index]!.position && best[earlier]! + weight(items[index]!) > best[index]!) {
				best[index] = best[earlier]! + weight(items[index]!)
				previous[index] = earlier
			}
		}
	}
	let end = 0
	for (let index = 1; index < count; index += 1) if (best[index]! > best[end]!) end = index
	const kept = new Set<number>()
	for (let index = end; index >= 0; index = previous[index]!) kept.add(index)
	return items.filter((_, index) => !kept.has(index)).map(item => item.id)
}

/** base 和 head 兩份索引的語意 diff（見檔頭）。 */
export function semanticDiff(base: DerivedIndex, head: DerivedIndex, policy: ImpactPolicy): SemanticDiff {
	const before = nodeDigests(base, policy)
	const after = nodeDigests(head, policy)
	const reorderedIds = relativelyReordered(before, after, policy)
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
		const hintsChanged = old !== undefined && now !== undefined ? changedHints(old, now) : []
		const sourceChanged = old !== undefined && now !== undefined && old.sourceDigest !== now.sourceDigest
		const movedFrom = movedFromOf(old, now, policy)
		const previousKind = old && now && old.kind !== now.kind ? old.kind : undefined
		const reordered = movedFrom === undefined && reorderedIds.has(id)
		if (status === 'unchanged' && !notesChanged && hintsChanged.length === 0 && !sourceChanged && movedFrom === undefined && !reordered) continue
		changes.push(Object.freeze({
			id,
			kind: shown.kind,
			file: shown.file,
			...(shown.parent === undefined ? {} : { parent: shown.parent }),
			deleted: now?.deleted ?? false,
			status,
			affectsReferrers: status !== 'unchanged',
			notesChanged,
			...(hintsChanged.length === 0 ? {} : { hintsChanged }),
			...(sourceChanged ? { sourceChanged: true as const } : {}),
			...(movedFrom === undefined ? {} : { movedFrom }),
			...(previousKind === undefined ? {} : { previousKind }),
			...(shown.holder === undefined ? {} : { holder: shown.holder }),
			reordered,
			digests: { base: old?.digest ?? null, head: now?.digest ?? null },
		}))
	}
	changes.push(...documentChanges(base, head, policy))
	changes.sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.id, b.id))
	return { nodes: changes }
}

/** 搬到另一個上層：原本的上層（`optionalParent` 的種類從沒有上層的那一組搬來是 `null`）；沒有搬是 undefined。 */
function movedFromOf(old: NodeState | undefined, now: NodeState | undefined, policy: ImpactPolicy): string | null | undefined {
	if (old === undefined || now === undefined || old.kind !== now.kind || old.parent === now.parent) return undefined
	if (policy.positionFields[now.kind]?.optionalParent === true) return old.parent ?? null
	return old.parent !== undefined && now.parent !== undefined ? old.parent : undefined
}

/** 文件資源的差別（見檔頭）：內容不同的每一份一筆。 */
function documentChanges(base: DerivedIndex, head: DerivedIndex, policy: ImpactPolicy): readonly NodeChange[] {
	const changes: NodeChange[] = []
	for (const kind of new Set([...base.documents.keys(), ...head.documents.keys()])) {
		const old = base.documents.get(kind)
		const now = head.documents.get(kind)
		const digest = (data: JsonObject | undefined) => data === undefined ? null : sha256(canonicalJsonStringify({ kind, content: data }))
		const digests = { base: digest(old?.data), head: digest(now?.data) }
		if (digests.base === digests.head) continue
		changes.push(Object.freeze({
			id: kind,
			kind,
			file: (now ?? old)!.file,
			deleted: false,
			status: old === undefined ? 'added' as const : now === undefined ? 'removed' as const : 'modified' as const,
			affectsReferrers: false,
			notesChanged: false,
			reordered: false,
			digests,
			...policy.documentChange?.(kind, old?.data, now?.data),
		}))
	}
	return changes
}

/** 變更集在某個時間點的內容：base（目標分支同步到的 commit）和 head。 */
export type ChangeSetPoint = Readonly<{ base: DerivedIndex; head: DerivedIndex }>

/**
 * D152「自上次確認以來」的修改：只看這個變更集自己的修改，同步帶進來的目標分支修改不算（21 §5〔推得：D147、D149、D152〕）。
 *
 * 每個節點在一個時間點的「自己的修改」是：head 和 base 的 digest 相同（或兩邊都沒有）時是「沒有修改」，否則是 head 的 digest（head 沒有
 * 這個節點時是「不見了」）。上次確認時（`previous`，P1-14 確認時記下 base 和 head 兩個 commit）和現在（`current`）的「自己的修改」不同的
 * 節點才列出，內容是上次的 head 和現在的 head 之間的 diff（{@link semanticDiff} 的格式）。所以：
 *
 * - 這個變更集沒動過、同步帶進來目標分支修改的節點：兩個時間點都是「沒有修改」，不列。
 * - 確認之後又改了：列出。只改 notes（digest 不變）不列（D152）。
 * - 同步時衝突、採用了目標分支的版本，讓這個變更集原本的修改不見了：「自己的修改」從有變成沒有，列出（保守：變更集對它做的事改變了）。
 */
export function ownChangesSince(previous: ChangeSetPoint, current: ChangeSetPoint, policy: ImpactPolicy): SemanticDiff {
	const own = (point: ChangeSetPoint) => {
		const base = nodeDigests(point.base, policy)
		const head = nodeDigests(point.head, policy)
		return (id: string) => {
			const before = base.get(id)?.digest
			const after = head.get(id)?.digest
			return before === after ? 'none' : after ?? 'gone'
		}
	}
	const was = own(previous)
	const now = own(current)
	return { nodes: semanticDiff(previous.head, current.head, policy).nodes.filter(node => was(node.id) !== now(node.id)) }
}
