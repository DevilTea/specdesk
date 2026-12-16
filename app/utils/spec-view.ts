import type { RelationEdge } from '../../src/platform/semantic/local-relations'
import type { OutlineEntryView } from '../../src/server/projects/semantic-views'

/**
 * 語意規格畫面（P1-26、W-03i1；11 §6）用的純函式：把伺服器給的資料排成畫面要的形狀。這裡不讀資料、不決定規格的意思，只做排版：
 * 大綱樹怎麼分層、決策表的欄怎麼對上、關聯圖的節點放哪裡。伺服器才是權威。
 */

// ---- 大綱樹 ----

export type OutlineLeaf = Readonly<{ id: string; title: string; deleted?: true; key?: string }>
export type OutlineRuleNode = Readonly<{ id: string; statement: string; deleted?: true; scenarios: readonly OutlineLeaf[] }>
export type OutlineFeatureNode = Readonly<{ id: string; title: string; deleted?: true; rules: readonly OutlineRuleNode[]; scenarios: readonly OutlineLeaf[] }>
export type OutlineStoryNode = Readonly<{ id: string; title: string; deleted?: true; features: readonly OutlineFeatureNode[] }>

/**
 * 大綱樹（11 §6「Story → Feature → Rule；Scenario 列在它 `demonstrates` 的節點底下」）。
 *
 * - 一個 Feature 被幾個 Story 當成動機，就在每個 Story 底下各出現一次；沒有任何列出來的 Story 指到的 Feature 放在 `features`。
 * - Scenario 示範幾個節點，就在每個節點底下各出現一次；示範的節點都不在大綱裡（已刪除、或這一頁沒有列）的放在 `scenarios`。
 * - 名詞和 Lifecycle 各自一組（計畫的 W-03i1：名詞出現在大綱）。
 */
export type OutlineTree = Readonly<{
	stories: readonly OutlineStoryNode[]
	features: readonly OutlineFeatureNode[]
	scenarios: readonly OutlineLeaf[]
	nouns: readonly OutlineLeaf[]
	lifecycles: readonly OutlineLeaf[]
}>

const leaf = (entry: OutlineEntryView): OutlineLeaf => ({ id: entry.id, title: entry.title, ...(entry.deleted ? { deleted: true as const } : {}), ...(entry.key === undefined ? {} : { key: entry.key }) })

export function buildOutlineTree(entries: readonly OutlineEntryView[]): OutlineTree {
	const featureEntries = entries.filter(entry => entry.kind === 'feature')
	const targets = new Set<string>(featureEntries.flatMap(feature => [feature.id, ...(feature.rules ?? []).map(rule => rule.id)]))
	const demonstrating = new Map<string, OutlineLeaf[]>()
	const loose: OutlineLeaf[] = []
	for (const entry of entries) {
		if (entry.kind !== 'scenario') continue
		const shown = [...new Set(entry.demonstrates ?? [])].filter(id => targets.has(id))
		if (shown.length === 0) loose.push(leaf(entry))
		for (const id of shown) demonstrating.set(id, [...(demonstrating.get(id) ?? []), leaf(entry)])
	}
	const features = new Map<string, OutlineFeatureNode>(featureEntries.map(entry => [entry.id, {
		id: entry.id,
		title: entry.title,
		...(entry.deleted ? { deleted: true as const } : {}),
		rules: (entry.rules ?? []).map(rule => ({ id: rule.id, statement: rule.statement, ...(rule.deleted ? { deleted: true as const } : {}), scenarios: demonstrating.get(rule.id) ?? [] })),
		scenarios: demonstrating.get(entry.id) ?? [],
	}]))
	const motivated = new Set<string>()
	const stories = entries.filter(entry => entry.kind === 'story').map((entry): OutlineStoryNode => {
		const own = [...new Set(entry.motivates ?? [])].flatMap((id) => {
			const feature = features.get(id)
			return feature ? [feature] : []
		})
		for (const feature of own) motivated.add(feature.id)
		return { id: entry.id, title: entry.title, ...(entry.deleted ? { deleted: true as const } : {}), features: own }
	})
	return {
		stories,
		features: [...features.values()].filter(feature => !motivated.has(feature.id)),
		scenarios: loose,
		nouns: entries.filter(entry => entry.kind === 'noun').map(leaf),
		lifecycles: entries.filter(entry => entry.kind === 'lifecycle').map(leaf),
	}
}

export type OutlineName = Readonly<{ kind: string; title: string }>

/** 大綱裡每個節點的種類和顯示名稱（Rule 是 statement 的顯示字串），給節點檢視和關聯圖查名稱用。 */
export function outlineNames(entries: readonly OutlineEntryView[]): ReadonlyMap<string, OutlineName> {
	const names = new Map<string, OutlineName>()
	for (const entry of entries) {
		names.set(entry.id, { kind: entry.kind, title: entry.title })
		for (const rule of entry.rules ?? []) names.set(rule.id, { kind: 'rule', title: rule.statement })
	}
	return names
}

/** 大綱樹裡要展開哪些節點，才看得到 `id`（Story 和 Feature 的 ID；樹上的路徑用 `/` 接起來）。 */
export function outlinePathsTo(tree: OutlineTree, id: string): readonly string[] {
	const open: string[] = []
	const inFeature = (feature: OutlineFeatureNode, prefix: string): boolean => {
		const path = `${prefix}${feature.id}`
		const below = feature.rules.some(rule => rule.id === id || rule.scenarios.some(scenario => scenario.id === id)) || feature.scenarios.some(scenario => scenario.id === id)
		if (below) open.push(path)
		return below || feature.id === id
	}
	for (const story of tree.stories) {
		let inside = false
		for (const feature of story.features) inside = inFeature(feature, `${story.id}/`) || inside
		if (inside) open.push(story.id)
	}
	for (const feature of tree.features) inFeature(feature, '')
	return open
}

// ---- 決策表 ----

type Json = Readonly<Record<string, unknown>>
const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

export type DecisionColumn = Readonly<{
	/** 欄的 ID（讀到的表沒有帶時是位置）。 */
	id: string
	/** 欄的顯示名稱：來源的名稱；Lifecycle 欄是 member 的路徑，讀不出來時是空的（畫面改寫 Lifecycle 的名稱）。 */
	label: string
	/** Lifecycle 欄才有。 */
	lifecycleId?: string
}>

export type DecisionRow = Readonly<{ id: string; key: string; title?: string; when: readonly (unknown | undefined)[]; then: readonly (unknown | undefined)[] }>

export type DecisionTableLayout = Readonly<{
	key: string
	title?: string
	hitPolicy: string
	inputs: readonly DecisionColumn[]
	outputs: readonly Readonly<{ key: string; title?: string }>[]
	rows: readonly DecisionRow[]
}>

const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined
const lower = (value: string): string => value.toLowerCase()

function columnOf(input: unknown, index: number): DecisionColumn {
	const column = isJson(input) && 'source' in input ? input : { source: input }
	const id = text((column as Json).id) ?? String(index)
	const source = (column as Json).source
	if (typeof source === 'string') return { id, label: source }
	if (!isJson(source)) return { id, label: '' }
	if (typeof source.lifecycleId === 'string') {
		const member = Array.isArray(source.member) ? source.member.filter((item): item is string => typeof item === 'string') : []
		return { id, label: member.join('.'), lifecycleId: source.lifecycleId }
	}
	return { id, label: text(source.noun) ?? text(source.formula) ?? text(source.predicate) ?? '' }
}

/** 伺服器給的每個欄的稱呼（`decisionTableColumns`）：`key` 是 `when` 裡寫這個欄用的 key，`display` 是欄的顯示名稱。 */
export type DecisionColumnName = Readonly<{ id: string; key: string; display: string }>

/**
 * Rule 的決策表（伺服器讀取時的 key 檢視，`decision-table-key-view.ts`）排成一張表：一欄一個輸入、一欄一個輸出，一列一條規則。
 *
 * `when` 的 key 是欄的顯示名稱或欄的 ID。哪個 key 是哪一欄、欄頭寫什麼，照伺服器給的 `names`（和 key 檢視同一份判斷）。沒有 `names` 的欄
 * 只認欄的 ID 和從來源讀得出來的名稱（根是 FSM 的 Lifecycle 欄讀不出來）；對不上任何欄的 key 另外列成一欄，不猜它是哪一欄：猜錯會把值
 * 放到別的欄底下。沒寫的格是「任何值」（11 §8）。格式不對的表（繞過服務的檔案）回傳 undefined，畫面照診斷顯示。
 */
export function decisionTableLayout(table: unknown, names: readonly DecisionColumnName[] = []): DecisionTableLayout | undefined {
	if (!isJson(table) || !Array.isArray(table.inputs) || !Array.isArray(table.outputs) || !Array.isArray(table.rules)) return undefined
	const named = new Map(names.map(name => [name.id, name]))
	const inputs = table.inputs.map((input, index): DecisionColumn => {
		const column = columnOf(input, index)
		const name = named.get(column.id)
		return name ? { ...column, label: name.display } : column
	})
	const rules = table.rules.filter(isJson)
	const known = new Map<string, number>()
	for (const [index, column] of inputs.entries()) known.set(lower(column.id), index)
	for (const [index, column] of inputs.entries()) {
		const key = named.get(column.id)?.key ?? column.label
		if (key !== '' && !known.has(lower(key))) known.set(lower(key), index)
	}
	for (const rule of rules) {
		if (!isJson(rule.when)) continue
		for (const key of Object.keys(rule.when)) {
			if (known.has(lower(key))) continue
			known.set(lower(key), inputs.length)
			inputs.push({ id: key, label: key })
		}
	}
	const outputs = table.outputs.filter(isJson).map((output) => {
		const title = text(output.title)
		return { key: text(output.key) ?? '', ...(title === undefined ? {} : { title }) }
	})
	const rows = rules.map((rule, position): DecisionRow => {
		const when: (unknown | undefined)[] = inputs.map(() => undefined)
		if (isJson(rule.when)) {
			for (const [key, cell] of Object.entries(rule.when)) {
				const index = known.get(lower(key))
				if (index !== undefined) when[index] = cell
			}
		}
		const then = outputs.map(output => isJson(rule.then) ? rule.then[output.key] : undefined)
		const title = text(rule.title)
		return { id: text(rule.id) ?? String(position), key: text(rule.key) ?? '', ...(title === undefined ? {} : { title }), when, then }
	})
	const title = text(table.title)
	return { key: text(table.key) ?? '', ...(title === undefined ? {} : { title }), hitPolicy: text(table.hitPolicy) ?? '', inputs, outputs, rows }
}

function conditionText(value: unknown): string {
	if (typeof value === 'string') return value
	if (typeof value === 'boolean' || typeof value === 'number') return String(value)
	if (!isJson(value)) return JSON.stringify(value) ?? ''
	const low = value.gte !== undefined ? `[${String(value.gte)}` : value.gt !== undefined ? `(${String(value.gt)}` : undefined
	const high = value.lte !== undefined ? `${String(value.lte)}]` : value.lt !== undefined ? `${String(value.lt)})` : undefined
	if (low !== undefined && high !== undefined) return `${low}, ${high}`
	if (value.gte !== undefined) return `≥ ${String(value.gte)}`
	if (value.gt !== undefined) return `> ${String(value.gt)}`
	if (value.lte !== undefined) return `≤ ${String(value.lte)}`
	if (value.lt !== undefined) return `< ${String(value.lt)}`
	return JSON.stringify(value)
}

/**
 * 一個儲存格或輸出值的顯示字串（11 §8）：boolean、enum 的值、狀態的 key、十進位字串照寫；區間寫成數學的區間（`[1, 5)`），只有一邊時寫
 * 比較（`≥ 1`）；清單是聯集，用 `or`（畫面語言的「或」）接起來。
 */
export function cellText(value: unknown, or: string): string {
	return Array.isArray(value) ? value.map(conditionText).join(` ${or} `) : conditionText(value)
}

// ---- 局部關聯圖 ----

export type RelationPair = Readonly<{ key: string; a: string; b: string; edges: readonly RelationEdge[] }>

/** 同一對節點之間的關係收成一組（兩個方向都算同一對），一對畫一條線；組的順序照第一次出現。 */
export function relationPairs(edges: readonly RelationEdge[]): readonly RelationPair[] {
	const pairs = new Map<string, { a: string; b: string; edges: RelationEdge[] }>()
	for (const edge of edges) {
		const [a, b] = edge.from < edge.to ? [edge.from, edge.to] : [edge.to, edge.from]
		const key = `${a}|${b}`
		const pair = pairs.get(key) ?? { a, b, edges: [] }
		pair.edges.push(edge)
		pairs.set(key, pair)
	}
	return [...pairs.entries()].map(([key, pair]) => ({ key, ...pair }))
}

export type RelationPoint = Readonly<{ x: number; y: number }>

export const RELATION_GRAPH_WIDTH = 760
export const RELATION_GRAPH_HEIGHT = 460

/**
 * 節點的位置：中心在正中央，第一層繞一圈，第二層繞外面一圈（橢圓，寬比高長，標籤才放得下）。第二層的節點排在它連到的第一層節點附近，
 * 線才不會橫越整張圖。同樣的輸入算出同樣的位置。
 */
export function relationLayout(center: string, nodes: readonly Readonly<{ id: string; distance: number }>[], edges: readonly RelationEdge[]): ReadonlyMap<string, RelationPoint> {
	const cx = RELATION_GRAPH_WIDTH / 2
	const cy = RELATION_GRAPH_HEIGHT / 2
	const points = new Map<string, RelationPoint>([[center, { x: cx, y: cy }]])
	const angles = new Map<string, number>()
	const first = nodes.filter(node => node.id !== center && node.distance <= 1)
	const second = nodes.filter(node => node.id !== center && node.distance > 1)
	const place = (ring: readonly Readonly<{ id: string }>[], rx: number, ry: number, offset: number): void => {
		for (const [index, node] of ring.entries()) {
			const angle = offset + (2 * Math.PI * index) / Math.max(ring.length, 1)
			angles.set(node.id, angle)
			points.set(node.id, { x: Math.round(cx + rx * Math.cos(angle)), y: Math.round(cy + ry * Math.sin(angle)) })
		}
	}
	place(first, second.length > 0 ? 170 : 250, second.length > 0 ? 95 : 150, -Math.PI / 2)
	const anchorAngle = (id: string): number => {
		for (const edge of edges) {
			const other = edge.from === id ? edge.to : edge.to === id ? edge.from : undefined
			const angle = other === undefined ? undefined : angles.get(other)
			if (angle !== undefined) return angle
		}
		return 0
	}
	const ordered = second.map((node, index) => ({ node, index, angle: anchorAngle(node.id) })).sort((a, b) => a.angle - b.angle || a.index - b.index).map(item => item.node)
	place(ordered, 330, 195, -Math.PI / 2 + (ordered.length > 0 ? Math.PI / ordered.length : 0))
	return points
}

/** 圖上的標籤：太長時截斷（完整的名稱在清單和提示裡）。照字元算，不切壞代理對。 */
export function shortLabel(value: string, max = 14): string {
	const characters = [...value]
	return characters.length <= max ? value : `${characters.slice(0, max - 1).join('')}…`
}

// ---- 共用 ----

/** 畫面要讀哪裡的規格（D84）：一條長期分支，或一個開啟中的變更集（預覽）。 */
export type SpecSource = Readonly<{ branch: string }> | Readonly<{ changeSetId: string }>

export type SpecNodeKind = 'story' | 'feature' | 'rule' | 'scenario' | 'noun' | 'lifecycle' | 'missing'

/** 每種節點的圖示（圖示旁邊一定有文字或給讀屏的名稱，DESIGN.md）。 */
export const SPEC_KIND_ICONS: Readonly<Record<SpecNodeKind, string>> = Object.freeze({
	story: 'i-lucide-book-open',
	feature: 'i-lucide-package',
	rule: 'i-lucide-scale',
	scenario: 'i-lucide-list-checks',
	noun: 'i-lucide-tag',
	lifecycle: 'i-lucide-workflow',
	missing: 'i-lucide-circle-help',
})

export function specNodeKind(kind: string): SpecNodeKind {
	return Object.hasOwn(SPEC_KIND_ICONS, kind) ? kind as SpecNodeKind : 'missing'
}

/** 局部關聯圖上的節點：語意規格的六種、不存在的目標（`missing`），其餘是引用到的別的資源（`other`：fixture、View、Asset 這些）。 */
export type RelationNodeKind = SpecNodeKind | 'other'

export const RELATION_KIND_ICONS: Readonly<Record<RelationNodeKind, string>> = Object.freeze({ ...SPEC_KIND_ICONS, other: 'i-lucide-file' })

export function relationNodeKind(node: Readonly<{ kind: string; missing?: true }>): RelationNodeKind {
	if (node.missing) return 'missing'
	return node.kind !== 'missing' && Object.hasOwn(SPEC_KIND_ICONS, node.kind) ? node.kind as SpecNodeKind : 'other'
}

/** 一個 Scenario 分段的步驟（`readingText.steps` 這些）照前提、動作、預期結果分組，空的組不列（D435 (5)、(6)）。 */
export type SpecStepGroup<Line> = Readonly<{ section: 'given' | 'when' | 'then'; lines: readonly Line[] }>
export function specStepGroups<Line>(steps: Readonly<Record<'given' | 'when' | 'then', readonly Line[]>> | undefined): readonly SpecStepGroup<Line>[] {
	return steps ? (['given', 'when', 'then'] as const).map(section => ({ section, lines: steps[section] })).filter(item => item.lines.length > 0) : []
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const LATIN_OR_DIGIT = /[A-Za-z0-9]/

/**
 * 兩個字之間要不要隔一個空格：中日韓的字和英數字相鄰時隔開（「是 0」、「merged 時」），標點旁邊不隔（「0、」、「merged。」）。有一邊沒有字時不隔。
 */
export function cjkGap(left: string | undefined, right: string | undefined): boolean {
	if (!left || !right) return false
	return (CJK.test(left) && LATIN_OR_DIGIT.test(right)) || (LATIN_OR_DIGIT.test(left) && CJK.test(right))
}

/**
 * 換成是、否的 boolean 前面如果是「是」（原句寫「滿足是 {{value}}」），把那個「是」換成全形冒號：「滿足：否」，不寫成讀起來像疑問詞的
 * 「滿足是否」（homelab 比對 #218）。只動一般文字，名詞和值的格子（`locked`）不動。
 */
export function foldCopula(parts: readonly string[], replaced: readonly boolean[], locked: readonly boolean[] = []): readonly string[] {
	const out = [...parts]
	for (let index = 1; index < out.length; index++) {
		if (!replaced[index] || replaced[index - 1] || locked[index - 1]) continue
		const before = out[index - 1]!.trimEnd()
		if (before.endsWith('是')) out[index - 1] = `${before.slice(0, -1).trimEnd()}：`
	}
	return out
}

/**
 * 填好的值換成別的字（boolean 寫成是、否）之後，原文為了數字或 true／false 留的空格可能變多餘（「滿足是 否」）。`parts` 是相鄰的幾段字，
 * `replaced` 是換過字的那幾段：它前後緊鄰的一個半形空格，兩邊的字照 {@link cjkGap} 不用隔、也不是兩個英數字相鄰時拿掉。`locked` 的段（名詞、
 * 其他值）不動。其他空格照原樣。
 */
export function tightenReplaced(parts: readonly string[], replaced: readonly boolean[], locked: readonly boolean[] = []): readonly string[] {
	const out = [...parts]
	const keep = (left: string | undefined, right: string | undefined) => cjkGap(left, right) || (!!left && !!right && LATIN_OR_DIGIT.test(left) && LATIN_OR_DIGIT.test(right))
	for (let index = 0; index < out.length; index++) {
		if (!replaced[index] || out[index] === '') continue
		const before = out[index - 1]
		if (before !== undefined && !replaced[index - 1] && !locked[index - 1] && before.endsWith(' ') && !keep(before.at(-2), out[index]![0])) out[index - 1] = before.slice(0, -1)
		const after = out[index + 1]
		if (after !== undefined && !replaced[index + 1] && !locked[index + 1] && after.startsWith(' ') && !keep(out[index]!.at(-1), after[1])) out[index + 1] = after.slice(1)
	}
	return out
}
