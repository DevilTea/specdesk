import type { HandoffExpansion } from './expansion'

/**
 * 取用規格材料的材料種類（18 §2「材料種類」〔共識：D458、D461〕）：呼叫端用選填的 `materials` 指定要哪幾類，沒有給時照展開規則全給。
 *
 * - **白名單**（D461 第 (2) 點）：`rules`、`scenarios`、`lifecycles`、`definitions`（名詞和定義）、`decisions`、`fixtures`、`readiness`
 *   （包括 `unresolved` 和 `normalization`）。空陣列或不認得的值拒絕。測試案例模組的 `tests` 隨那個模組加上（D461 第 (4) 點），還沒有這個
 *   模組，所以現在不認得（D46）。
 * - **一律回傳**（D461 第 (2) 點）：表頭（`contextId`、`scope`、`pinned`、`provenance`、`authority`、`assumptions`）、範圍節點本身、
 *   `references` 和動機 Story 的摘要（`stories`）。範圍是 Lifecycle 時展開到的 Feature 當成範圍的一部分，一律帶（D478）。
 * - **`pinned`**（D461 第 (3) 點）：`gitCommit` 和展開的節點清單照舊全記；每個資源的 digest 只記選到的材料，加上範圍節點和動機 Story。選了
 *   `readiness` 時全記。過期只看選到的材料和一律回傳的節點（`pinned.ts` 的 `trackedPins`）。
 * - 重複的值當成一個，順序不影響結果（{@link normalizeMaterials} 排成白名單的順序）〔判讀：D461 只拒絕空陣列和不認得的值〕。
 */

export const SPEC_MATERIALS = Object.freeze(['rules', 'scenarios', 'lifecycles', 'definitions', 'decisions', 'fixtures', 'readiness'] as const)
export type SpecMaterial = typeof SPEC_MATERIALS[number]

/** 回應裡只在選了對應的材料時才帶的欄位。 */
export const MATERIAL_FIELDS = Object.freeze({
	fixtures: 'fixtures',
	lifecycles: 'lifecycles',
	nouns: 'definitions',
	definitions: 'definitions',
	decisions: 'decisions',
	readiness: 'readiness',
	unresolved: 'readiness',
	normalization: 'readiness',
} as const satisfies Readonly<Record<string, SpecMaterial>>)
export type MaterialField = keyof typeof MATERIAL_FIELDS

export function isSpecMaterial(value: unknown): value is SpecMaterial {
	return typeof value === 'string' && (SPEC_MATERIALS as readonly string[]).includes(value)
}

/**
 * 去掉重複、排成白名單的順序。空陣列或有不認得的值時是 undefined（呼叫端照 `handoff.invalid_input` 或 `handoff.invalid_uri` 拒絕）。
 */
export function normalizeMaterials(values: readonly unknown[]): readonly SpecMaterial[] | undefined {
	if (values.length === 0 || !values.every(isSpecMaterial)) return undefined
	const wanted = new Set(values)
	return Object.freeze(SPEC_MATERIALS.filter(material => wanted.has(material)))
}

export const MATERIALS_INPUT_MESSAGE = `materials lists the kinds of material to return, at least one of ${SPEC_MATERIALS.join(', ')} (D461); leave it out for all of them.`

/** 選了 `readiness`（或沒有給 `materials`）：`pinned` 全記（D461 第 (3) 點：readiness 依賴範圍內的全部內容）。 */
export function pinsEverything(materials: readonly SpecMaterial[] | undefined): boolean {
	return materials === undefined || materials.includes('readiness')
}

/**
 * 給了 `materials` 時，回應和 `pinned.resources` 留下的資源：範圍節點、動機 Story，加上選到的材料。內嵌在節點裡、有自己 digest 的單位
 * （例子列，D357）跟著持有它的節點：範圍節點的列跟著範圍節點，其他 Scenario 的列跟著 `scenarios`。
 *
 * 範圍是 Lifecycle 時由錨定的 Rule 展開到的 Feature（18 §2.1）當成範圍的一部分：和範圍節點、動機 Story 一樣一律帶、一律 pin，改了就過期
 * （D478）。所以 Rule 項目的 `parent` 一律讀得到。
 */
export function materialFilter(expansion: HandoffExpansion, materials: readonly SpecMaterial[]): (resource: Readonly<{ ref: string; holder?: string }>) => boolean {
	const chosen = new Set<SpecMaterial>(materials)
	const nodes = new Set<string>([expansion.scope.id])
	for (const node of expansion.nodes) if (keepsItem(materials, node)) nodes.add(node.id)
	const kept = new Set<string>([...nodes, ...expansion.stories.map(story => story.id)])
	if (chosen.has('fixtures')) for (const fixture of expansion.fixtures) kept.add(fixture.id)
	if (chosen.has('lifecycles')) for (const lifecycle of expansion.lifecycles) kept.add(lifecycle.id)
	const definitions = new Set(expansion.definitions.map(definition => definition.id))
	if (chosen.has('definitions')) for (const id of definitions) kept.add(id)
	// 公式、Predicate、決策表也帶 `holder`（持有它的 Rule），但它們是 `definitions` 的材料，不跟著 Rule。
	return resource => kept.has(resource.ref) || (resource.holder !== undefined && !definitions.has(resource.ref) && nodes.has(resource.holder))
}

/**
 * 給了 `materials` 時回應的 `items` 留下哪些節點：範圍節點本身、範圍是 Lifecycle 時展開到的 Feature（D478），和選到的 Rule、Scenario
 * （見 {@link materialFilter}）。
 */
export function keepsItem(materials: readonly SpecMaterial[], item: Readonly<{ kind: string; role: string }>): boolean {
	if (item.role === 'scope') return true
	if (item.kind === 'rule') return materials.includes('rules')
	if (item.kind === 'scenario') return materials.includes('scenarios')
	// 展開的節點只有 Feature、Rule、Scenario；範圍不是自己的 Feature 只在範圍是 Lifecycle 時出現（`expansion.ts`）。
	return item.kind === 'feature'
}

/** 這次要不要帶這一種材料：沒有給 `materials` 時全給。 */
export function selects(materials: readonly SpecMaterial[] | undefined, material: SpecMaterial): boolean {
	return materials === undefined || materials.includes(material)
}
