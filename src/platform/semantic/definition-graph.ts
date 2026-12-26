import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type JsonObject } from '../../domain/validation'
import { DEFINED_BY_FIELD, definedByOf, sameDefinedType, type DefinedByKind, type DefinedByRef } from './defined-by'
import { walkNode, walkPredicate, type ExpressionReference } from './expression-format'
import { formulaValueType, worldOutputs, type ExpressionWorld } from './expression-world'
import type { StoredNounType, StoredValueType } from './noun-type'

/**
 * `definedBy` 的解析和定義之間的依賴圖（D468、D485；格式和型別相同的判斷在 `defined-by.ts`，那裡的檔頭說明規則）。
 */

// ---- 解析 ----

/**
 * 一個 `definedBy` 指到的東西。`ok` 時是定義的型別、所在的 Rule（輸出是持有它的表所在的 Rule）和是否實際上已刪除；`missing` 是不存在；`kind` 是種類不對
 * （`actual` 是實際的種類）；`untyped` 是公式的型別解析不到（它的型別名詞不存在或沒有型別，公式那一邊另外報）；`type` 是型別不同（D485）。
 */
export type DefinedByResolution =
	| Readonly<{ status: 'ok'; kind: DefinedByKind; target: string; type: StoredValueType; rule: string; table?: string; deleted: boolean }>
	| Readonly<{ status: 'missing'; kind: DefinedByKind; target: string }>
	| Readonly<{ status: 'kind'; kind: DefinedByKind; target: string; actual: string }>
	| Readonly<{ status: 'untyped'; kind: DefinedByKind; target: string }>
	| Readonly<{ status: 'type'; kind: DefinedByKind; target: string; type: StoredNounType; rule: string; table?: string; deleted: boolean }>

/** 不在 world 裡的 ID 的種類（衍生索引的資源，例如 Feature、Rule）；沒給或找不到時當成不存在。 */
export type KindLookup = (id: string) => string | undefined

/** 解析一個名詞的 `definedBy`（沒有、或形狀不對時是 undefined）。 */
export function resolveDefinedBy(world: ExpressionWorld, nounId: string, kindOf: KindLookup = () => undefined): DefinedByResolution | undefined {
	const noun = world.noun(nounId)
	const ref = definedByOf(noun?.data)
	if (!noun || !ref) return undefined
	const { kind, target } = ref
	const found = (type: StoredNounType | undefined, rule: string, deleted: boolean, table?: string): DefinedByResolution => {
		if (!type) return { status: 'untyped', kind, target }
		const base = { kind, target, rule, deleted, ...(table === undefined ? {} : { table }) }
		// 清單還不能由清單公式算出（11 §2「清單公式」），照型別不同報。
		return type.type !== 'list' && sameDefinedType(noun.type, type) ? { status: 'ok', type, ...base } : { status: 'type', type, ...base }
	}
	if (kind === 'output') {
		const output = worldOutputs(world).get(target)
		if (output) return found(output.type, output.table.rule, output.table.deleted, output.table.id)
	}
	else {
		const definition = world.definition(target)
		if (definition?.kind === kind) return found(kind === 'predicate' ? { type: 'boolean' } : formulaValueType(world, definition.element.formula!), definition.rule, definition.deleted)
	}
	const actual = actualKind(world, target, kindOf)
	return actual === undefined ? { status: 'missing', kind, target } : { status: 'kind', kind, target, actual }
}

function actualKind(world: ExpressionWorld, id: string, kindOf: KindLookup): string | undefined {
	if (world.noun(id)) return 'noun'
	const definition = world.definition(id)
	if (definition) return definition.kind
	if (worldOutputs(world).has(id)) return 'decision table output'
	if (world.decisionTable(id)) return 'decision table'
	if (world.property(id)) return 'property'
	if (world.enumValue(id)) return 'enum value'
	return kindOf(id)
}

// ---- 依賴圖 ----

/** 依賴圖的節點：`noun:<id>`（有 `definedBy` 的名詞）、`definition:<id>`（公式或 Predicate）、`table:<id>`（決策表）。 */
export type GraphNode = Readonly<{ kind: 'noun' | 'definition' | 'table'; id: string }>

/** 依賴圖的一條邊：從哪個節點、經過哪個引用（持有它的資源和 JSON pointer）、到哪個節點。 */
export type GraphEdge = Readonly<{ from: string; to: string; target: string; holder: Readonly<{ kind: 'noun' | 'rule'; id: string }>; path: string }>

export type DefinitionGraph = Readonly<{
	/** 一個名詞的 `definedBy` 解析的結果（有寫才有）。 */
	resolution: (noun: string) => DefinedByResolution | undefined
	/** 名詞照定義算（`definedBy` 解析得到、型別相同、不在循環上）時，它的定義；其他是 undefined。 */
	computed: (noun: string) => DefinedByRef | undefined
	/** 編譯時換成定義的名詞（{@link computed} 裡指到公式或 Predicate 的）。 */
	substitute: (noun: string) => Readonly<{ kind: 'formula' | 'predicate'; target: string }> | undefined
	/** 經過名詞或決策表的循環：每個循環是一個強連通元件的節點（照依賴的順序走一圈），和元件裡的邊。 */
	cycles: readonly Readonly<{ nodes: readonly GraphNode[]; edges: readonly GraphEdge[] }>[]
}>

const graphs = new WeakMap<ExpressionWorld, DefinitionGraph>()

const nodeKey = (kind: GraphNode['kind'], id: string) => `${kind}:${id}`
const parseKey = (key: string): GraphNode => {
	const at = key.indexOf(':')
	return { kind: key.slice(0, at) as GraphNode['kind'], id: key.slice(at + 1) }
}

/** 一個定義（公式或 Predicate）的值的引用：名詞、公式、Predicate、輸出（公式型別的 `{ noun }` 不算）。 */
function valueReferences(world: ExpressionWorld, id: string): readonly ExpressionReference[] {
	const definition = world.definition(id)
	if (!definition) return []
	const references: ExpressionReference[] = []
	const context = { definition: id, references }
	if (definition.element.formula) walkNode(definition.element.formula.expression, `${definition.element.path}/expression`, context)
	else walkPredicate(definition.element.predicate?.predicate, `${definition.element.path}/predicate`, context)
	return references.filter(reference => reference.kind === 'noun' || reference.kind === 'formula' || reference.kind === 'predicate' || reference.kind === 'output')
}

/** 決策表輸入欄的來源（名詞、公式、Predicate、輸出；Lifecycle 欄不算）和它在 Rule 裡的位置。 */
export function tableSourceReferences(table: JsonObject): readonly Readonly<{ kind: 'noun' | 'formula' | 'predicate' | 'output'; target: string; path: string }>[] {
	const found: { kind: 'noun' | 'formula' | 'predicate' | 'output'; target: string; path: string }[] = []
	for (const [index, column] of (Array.isArray(table.inputs) ? table.inputs : []).entries()) {
		const source = isRecord(column) && isRecord(column.source) ? column.source : undefined
		if (!source) continue
		for (const kind of ['noun', 'formula', 'predicate', 'output'] as const) if (isUuidV7(source[kind])) found.push({ kind, target: source[kind], path: `/decisionTable/inputs/${index}/source/${kind}` })
	}
	return found
}

/** 這個 Workspace 的依賴圖（見 `defined-by.ts` 的檔頭；每個 world 算一次）。 */
export function definitionGraph(world: ExpressionWorld): DefinitionGraph {
	const cached = graphs.get(world)
	if (cached) return cached
	const resolutions = new Map<string, DefinedByResolution>()
	for (const noun of world.nouns()) {
		const resolved = resolveDefinedBy(world, noun.id)
		if (resolved) resolutions.set(noun.id, resolved)
	}
	const edges = new Map<string, GraphEdge[]>()
	const add = (edge: GraphEdge) => edges.set(edge.from, [...(edges.get(edge.from) ?? []), edge])
	/** 指到的名詞有 `definedBy`（目標存在、種類對）時才往下走：其他名詞是自由的輸入，不會在循環上。 */
	const nounTarget = (id: string) => {
		const resolved = resolutions.get(id)
		return resolved?.status === 'ok' || resolved?.status === 'type' ? nodeKey('noun', id) : undefined
	}
	const targetOf = (kind: 'noun' | 'formula' | 'predicate' | 'output', id: string): string | undefined => {
		if (kind === 'noun') return nounTarget(id)
		if (kind === 'output') {
			const output = worldOutputs(world).get(id)
			return output ? nodeKey('table', output.table.id) : undefined
		}
		return world.definition(id)?.kind === kind ? nodeKey('definition', id) : undefined
	}
	for (const [nounId, resolved] of resolutions) {
		if (resolved.status !== 'ok' && resolved.status !== 'type') continue
		const to = targetOf(resolved.kind, resolved.target)
		if (to) add({ from: nodeKey('noun', nounId), to, target: resolved.target, holder: { kind: 'noun', id: nounId }, path: `/${DEFINED_BY_FIELD}/${resolved.kind}` })
	}
	for (const definition of world.definitions()) {
		for (const reference of valueReferences(world, definition.id)) {
			const to = targetOf(reference.kind as 'noun' | 'formula' | 'predicate' | 'output', reference.target)
			if (to) add({ from: nodeKey('definition', definition.id), to, target: reference.target, holder: { kind: 'rule', id: definition.rule }, path: reference.path })
		}
	}
	for (const table of world.decisionTables()) {
		for (const reference of tableSourceReferences(table.table)) {
			const to = targetOf(reference.kind, reference.target)
			if (to) add({ from: nodeKey('table', table.id), to, target: reference.target, holder: { kind: 'rule', id: table.rule }, path: reference.path })
		}
	}
	const cycles = stronglyConnected(edges)
	const cyclic = new Set(cycles.flatMap(cycle => cycle.nodes.map(node => nodeKey(node.kind, node.id))))
	const computed = (noun: string): DefinedByRef | undefined => {
		const resolved = resolutions.get(noun)
		return resolved?.status === 'ok' && !cyclic.has(nodeKey('noun', noun)) ? { kind: resolved.kind, target: resolved.target } : undefined
	}
	const graph: DefinitionGraph = {
		resolution: noun => resolutions.get(noun),
		computed,
		substitute: (noun) => {
			const found = computed(noun)
			return found && found.kind !== 'output' ? { kind: found.kind, target: found.target } : undefined
		},
		cycles,
	}
	graphs.set(world, graph)
	return graph
}

/** 經過名詞或決策表的強連通元件（Tarjan）：元件有兩個以上的節點，或節點指向自己。 */
function stronglyConnected(edges: ReadonlyMap<string, readonly GraphEdge[]>): DefinitionGraph['cycles'] {
	const index = new Map<string, number>()
	const low = new Map<string, number>()
	const stack: string[] = []
	const onStack = new Set<string>()
	const components: string[][] = []
	let counter = 0
	const nodes = [...new Set([...edges.keys(), ...[...edges.values()].flat().map(edge => edge.to)])].sort()
	// 疊代版的 Tarjan（依賴鏈可能很長，不用遞迴）。
	for (const root of nodes) {
		if (index.has(root)) continue
		const work: { node: string; next: number }[] = [{ node: root, next: 0 }]
		index.set(root, counter)
		low.set(root, counter++)
		stack.push(root)
		onStack.add(root)
		while (work.length > 0) {
			const frame = work.at(-1)!
			const out = edges.get(frame.node) ?? []
			if (frame.next < out.length) {
				const to = out[frame.next++]!.to
				if (!index.has(to)) {
					index.set(to, counter)
					low.set(to, counter++)
					stack.push(to)
					onStack.add(to)
					work.push({ node: to, next: 0 })
				}
				else if (onStack.has(to)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(to)!))
				continue
			}
			work.pop()
			if (work.length > 0) low.set(work.at(-1)!.node, Math.min(low.get(work.at(-1)!.node)!, low.get(frame.node)!))
			if (low.get(frame.node) !== index.get(frame.node)) continue
			const component: string[] = []
			let item: string
			do {
				item = stack.pop()!
				onStack.delete(item)
				component.push(item)
			} while (item !== frame.node)
			components.push(component)
		}
	}
	const result: { nodes: GraphNode[]; edges: GraphEdge[] }[] = []
	for (const component of components) {
		const members = new Set(component)
		const inside = component.flatMap(node => (edges.get(node) ?? []).filter(edge => members.has(edge.to)))
		if (inside.length === 0) continue
		if (!component.some(node => node.startsWith('noun:') || node.startsWith('table:'))) continue
		result.push({ nodes: cycleOrder(component.sort(), inside), edges: inside })
	}
	return result
}

/** 元件的節點照依賴的順序排（從最小的 key 出發沿元件裡的邊走），訊息才讀得出一圈。 */
function cycleOrder(component: readonly string[], inside: readonly GraphEdge[]): GraphNode[] {
	const order: string[] = []
	const seen = new Set<string>()
	let at: string | undefined = component[0]
	while (at !== undefined && !seen.has(at)) {
		seen.add(at)
		order.push(at)
		const from: string = at
		at = inside.filter(edge => edge.from === from).map(edge => edge.to).sort().find(to => !seen.has(to))
	}
	for (const node of component) if (!seen.has(node)) order.push(node)
	return order.map(parseKey)
}

/** 循環的訊息（`name` 把節點換成顯示的名稱）。 */
export function cycleMessage(nodes: readonly GraphNode[], name: (node: GraphNode) => string): string {
	const chain = [...nodes, nodes[0]!].map(name).join(' → ')
	return `The value depends on itself through ${chain}; a noun's definedBy, a formula, a predicate and a decision table's input columns cannot form a loop (D468, D472).`
}

/** 依賴圖節點的顯示名稱（`world` 裡的 `key`，表是表的 `key`）。 */
export function graphNodeName(world: ExpressionWorld, node: GraphNode): string {
	if (node.kind === 'table') {
		const table = world.decisionTable(node.id)
		return `the decision table ${table?.key ?? node.id}`
	}
	if (node.kind === 'noun') return `the noun ${world.keyOf(node.id) ?? node.id}`
	const definition = world.definition(node.id)
	return `the ${definition?.kind ?? 'definition'} ${definition?.element.key ?? node.id}`
}

/**
 * 一個資源持有的、在循環上的引用（B 級，D468、D472）：名詞的 `definedBy`、Rule 裡公式和 Predicate 的引用、決策表輸入欄的來源。每個循環在每個持有循環上的
 * 邊的資源各報一筆（位置是那個引用），只看幾個資源的驗證和整個 Workspace 的驗證結果相同。
 */
export function cycleFindings(world: ExpressionWorld, holder: Readonly<{ kind: 'noun' | 'rule'; id: string }>): readonly Readonly<{ code: string; path: string; target: string; message: string }>[] {
	const found: { code: string; path: string; target: string; message: string }[] = []
	for (const cycle of definitionGraph(world).cycles) {
		const message = cycleMessage(cycle.nodes, node => graphNodeName(world, node))
		for (const edge of cycle.edges) {
			if (edge.holder.kind !== holder.kind || edge.holder.id !== holder.id) continue
			if (found.some(item => item.path === edge.path)) continue
			found.push({ code: 'semantic.dependency_cycle', path: edge.path, target: edge.target, message })
		}
	}
	return found
}
