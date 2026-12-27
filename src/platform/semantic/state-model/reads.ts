import { isRecord } from '../../../domain/validation'
import { definitionGraph } from '../definition-graph'
import { referencedField } from '../expression-compile'
import { walkNode, walkPredicate, type ExpressionReference } from '../expression-format'
import { worldOutputs, type ExpressionWorld, type WorldDecisionTable } from '../expression-world'
import { OUTSIDE_FIELD } from '../noun-state'

/**
 * 一段規格讀到哪些資料（17 §1.1、§1.3、§6〔共識：D554、D555〕）。沿公式、Predicate、`definedBy` 和決策表的輸出一直讀下去。
 *
 * **參數蓋過存下來的值**：`given` 是這次呼叫給的參數（和這個結果挑的值）。讀到它們，讀的是傳進來的那一個，和存下來的那一份無關，所以記在 `given`，不記在 `nouns`。
 * 唯一的例外是 `outside: "increasing"`（現在），列在 `params` 也永遠是目前的時間。
 */
export type Reads = Readonly<{
	/** 讀到的名詞，包括由定義算出的（和它讀到的）。 */
	nouns: ReadonlySet<string>
	/** 讀到的參數和挑的值。 */
	given: ReadonlySet<string>
	/** 讀了狀態的 Lifecycle。 */
	lifecycles: ReadonlySet<string>
	/** 經過的公式和 Predicate、決策表。 */
	definitions: ReadonlySet<string>
	tables: ReadonlySet<string>
}>

/** 從哪裡開始讀。決策表可以只看幾欄（欄的 ID）。 */
export type ReadFrom =
	| Readonly<{ noun: string }>
	| Readonly<{ definition: string }>
	| Readonly<{ table: string; columns?: ReadonlySet<string> | undefined }>
	| Readonly<{ references: readonly ExpressionReference[] }>

const NOTHING: ReadonlySet<string> = new Set()

/** 列在 `params` 也是讀到現在的名詞。 */
export const isNow = (world: ExpressionWorld, noun: string): boolean => world.noun(noun)?.data[OUTSIDE_FIELD] === 'increasing'

/** 一個公式或 Predicate 的運算式和它的引用。 */
export function definitionReferences(world: ExpressionWorld, id: string): readonly ExpressionReference[] {
	const definition = world.definition(id)
	const references: ExpressionReference[] = []
	const context = { definition: id, references }
	if (definition?.element.formula) walkNode(definition.element.formula.expression, `${definition.element.path}/expression`, context)
	else if (definition) walkPredicate(definition.element.predicate?.predicate, `${definition.element.path}/predicate`, context)
	return references
}

/** 決策表的輸入欄（格式不對的略過）。 */
export const tableColumns = (table: WorldDecisionTable): readonly Readonly<{ id: string; source: Readonly<Record<string, unknown>> }>[] =>
	(Array.isArray(table.table.inputs) ? table.table.inputs : []).flatMap(column => isRecord(column) && typeof column.id === 'string' && isRecord(column.source) ? [{ id: column.id, source: column.source }] : [])

export function readsOf(world: ExpressionWorld, from: readonly ReadFrom[], given: ReadonlySet<string> = NOTHING): Reads {
	const nouns = new Set<string>()
	const taken = new Set<string>()
	const lifecycles = new Set<string>()
	const definitions = new Set<string>()
	const tables = new Set<string>()
	const columns = new Set<string>()
	const graph = definitionGraph(world)

	const readNoun = (id: string): void => {
		if (given.has(id) && !isNow(world, id)) {
			taken.add(id)
			return
		}
		if (nouns.has(id)) return
		nouns.add(id)
		const computed = graph.computed(id)
		if (computed?.kind === 'output') readOutput(computed.target)
		else if (computed) readDefinition(computed.target)
	}
	const readOutput = (id: string): void => {
		const table = worldOutputs(world).get(id)?.table
		if (table) readTable(table.id)
	}
	const readDefinition = (id: string): void => {
		if (definitions.has(id) || !world.definition(id)) return
		definitions.add(id)
		readReferences(definitionReferences(world, id))
	}
	const readTable = (id: string, only?: ReadonlySet<string>): void => {
		const table = world.decisionTable(id)
		if (!table) return
		tables.add(id)
		for (const { id: column, source } of tableColumns(table)) {
			if (columns.has(column) || (only && !only.has(column))) continue
			columns.add(column)
			if (typeof source.noun === 'string') readNoun(source.noun)
			else if (typeof source.output === 'string') readOutput(source.output)
			else if (typeof source.formula === 'string') readDefinition(source.formula)
			else if (typeof source.predicate === 'string') readDefinition(source.predicate)
			else if (typeof source.lifecycleId === 'string') lifecycles.add(source.lifecycleId)
		}
	}
	const readReferences = (references: readonly ExpressionReference[]): void => {
		for (const reference of references) {
			if (reference.kind === 'noun' || reference.kind === 'list') readNoun(reference.target)
			else if (reference.kind === 'formula' || reference.kind === 'predicate') readDefinition(reference.target)
			else if (reference.kind === 'output') readOutput(reference.target)
			else if (reference.kind === 'state') lifecycles.add(reference.target)
			else if (reference.kind === 'field' && reference.via && !reference.written) {
				// 沿 `ref` 讀對方那一筆：那份清單也讀了。
				const step = referencedField(world, reference)
				if (step && step !== 'notRef' && step.list !== undefined) readNoun(step.list)
			}
		}
	}
	for (const start of from) {
		if ('noun' in start) readNoun(start.noun)
		else if ('definition' in start) readDefinition(start.definition)
		else if ('table' in start) readTable(start.table, start.columns)
		else readReferences(start.references)
	}
	return { nouns, given: taken, lifecycles, definitions, tables }
}

export function mergeReads(parts: Iterable<Reads>): Reads {
	const all = [...parts]
	const merged = (pick: (reads: Reads) => ReadonlySet<string>): ReadonlySet<string> => new Set(all.flatMap(reads => [...pick(reads)]))
	return { nouns: merged(item => item.nouns), given: merged(item => item.given), lifecycles: merged(item => item.lifecycles), definitions: merged(item => item.definitions), tables: merged(item => item.tables) }
}
