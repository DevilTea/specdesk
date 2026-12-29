import { isRecord } from '../../../domain/validation'
import { claimConditions, claimSubjects, happensWith, isHappens, type ClaimCondition, type RuleClaim } from '../claim-format'
import { literalOf } from '../choice-terms'
import { cellConditions, isDecimalString, type StoredCell } from '../decision-table'
import { definitionGraph } from '../definition-graph'
import { formulaValueType } from '../expression-compile'
import { worldOutputs, type ExpressionWorld } from '../expression-world'
import { listChange, MAPPED_ITEM } from '../list-map'
import { readsList, type StoredFieldType, type StoredNounType, type StoredScalarType } from '../noun-type'
import { nounUses } from '../operation-returns'
import { INITIAL_FIELD, OUTSIDE_FIELD } from '../noun-state'
import { isNumeric } from './numbers'
import { operationParts, type OperationParts } from './parts'
import { tableColumns, type Reads } from './reads'
import type { Reason } from './reasons'
import type { Relevant } from './relevant'
import { bodyOf } from './subjects'
import { enter, itemOf, leaves, nounPlace, origins, placeField, placeKey, visit, type Item, type Place, type Step } from './terms'

/**
 * 和主張有關的規格裡寫了哪些運算式、比較，和每一個地方的值從哪裡存進來（17 §5.1、§6）。選候選值、上限，和看門檻、「只試了幾個值」都看這一份。只看寫法，不求值。
 */

/** 比較在哪裡，和讀到的 `given` 是哪一次給的：操作的參數（和這個結果挑的值），或主張的 `for`。 */
export type Context = Readonly<{
	given: ReadonlySet<string>
	operation?: string | undefined
	outcome?: string | undefined
	/** 位置，寫進原因。 */
	at: Omit<Reason, 'code'>
}>
/** 一個比較式。`scopes` 是外面一層一層的逐筆運算，從最外面開始。 */
export type Comparison = Readonly<{ op: string; args: readonly unknown[]; items: Item | undefined; scopes: readonly Scope[]; context: Context; claim?: ClaimCondition | undefined }>
export type Scope = Readonly<Record<string, unknown>>

/** 存進一個地方的一個式子。不是純量的式子（整份換掉的清單、一筆 `record`）時只知道 `places`，`computed` 是還有算出來的部分。 */
export type Source = Readonly<{ context: Context; items: Item | undefined } & (Readonly<{ by: 'value'; value: unknown }> | Readonly<{ by: 'places'; places: readonly Place[]; computed: boolean }>)>

export type Facts = Readonly<{
	comparisons: readonly Comparison[]
	/** 地方（`placeKey`）→ 存進去的每一個式子。 */
	sources: ReadonlyMap<string, readonly Source[]>
	places: ReadonlyMap<string, Place>
	/** 每一段運算式（和讀得到的那一筆）；決策表的格子不在裡面。 */
	bodies: readonly Readonly<{ value: unknown; items: Item | undefined; context: Context }>[]
	/** 決策表的數字欄：來源和格子裡的每一個數。 */
	columns: readonly Readonly<{ source: Readonly<Record<string, unknown>>; numbers: readonly string[]; context: Context }>[]
	parts: readonly OperationParts[]
	/** 一個讀值的節點讀到的地方；`given` 是這次給的。讀不出是哪裡的是空的。 */
	placesOf: (node: unknown, items: Item | undefined, context: Context) => readonly Place[]
	/** 一個式子的值由哪些地方的值算出來：`arithmetic` 是加減乘除過的，其他是原封不動。`if` 的條件不算。 */
	parents: (value: unknown, items: Item | undefined, context: Context) => readonly Readonly<{ place: Place; arithmetic: boolean }>[]
}>

export const COMPARISON_OPS: ReadonlySet<unknown> = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'subset'])
export const ARITHMETIC_OPS: ReadonlySet<unknown> = new Set(['add', 'sub', 'mul', 'div', 'round'])
const NONE: ReadonlySet<string> = new Set()

/** 整個執行中都不會變、而且寫了值的：設定（17 §4）。 */
export function isSetting(world: ExpressionWorld, noun: string): boolean {
	const data = world.noun(noun)?.data
	return data !== undefined && Object.hasOwn(data, INITIAL_FIELD) && data[OUTSIDE_FIELD] !== 'free' && !nounUses(world).changes.has(noun)
}

export function factsOf(world: ExpressionWorld, relevant: Relevant, claim: RuleClaim): Facts {
	const parts = [...relevant.operations.keys()].flatMap(id => operationParts(world, id) ?? [])
	const comparisons: Comparison[] = []
	const bodies: { value: unknown; items: Item | undefined; context: Context }[] = []
	const columns: { source: Readonly<Record<string, unknown>>; numbers: readonly string[]; context: Context }[] = []
	const sources = new Map<string, Source[]>()
	const places = new Map<string, Place>()

	const walk = (value: unknown, items: Item | undefined, scopes: readonly Scope[], context: Context, from?: ClaimCondition): void => {
		if (Array.isArray(value)) return value.forEach(item => walk(item, items, scopes, context, from))
		if (!isRecord(value) || Object.hasOwn(value, 'literal') || Object.hasOwn(value, 'state')) return
		if (isHappens(value)) {
			const operation = isRecord(value.happens) && typeof value.happens.operationId === 'string' ? value.happens.operationId : undefined
			// `with` 的每一項也是比較：左邊是那次呼叫給的，右邊讀的是主張的。
			for (const [noun, item] of happensWith(value)) {
				comparisons.push({ op: 'eq', args: [{ with: noun, operation }, item], items, scopes, context, claim: from })
				walk(item, items, scopes, context, from)
			}
			return
		}
		if (COMPARISON_OPS.has(value.op) && Array.isArray(value.args)) comparisons.push({ op: String(value.op), args: value.op === 'in' ? [value.args[0], ...Array.isArray(value.args[1]) ? value.args[1] : []] : value.args, items, scopes, context, claim: from })
		const listed = readsList(value)
		for (const [key, item] of Object.entries(value)) {
			const outside = !listed || key === 'list' || key === 'limit'
			walk(item, outside ? items : enter(world, value, items), outside ? scopes : [...scopes, value], context, from)
		}
	}
	const body = (value: unknown, items: Item | undefined, context: Context, from?: ClaimCondition) => {
		bodies.push({ value, items, context })
		walk(value, items, [], context, from)
	}
	/** 一段規格讀到的公式、Predicate 和決策表，各自看一次。 */
	const follow = ({ definitions, tables }: Pick<Reads, 'definitions' | 'tables'>, context: Context, from?: ClaimCondition) => {
		for (const id of definitions) body(bodyOf(world, id), undefined, context, from)
		for (const id of tables) {
			const table = world.decisionTable(id)
			if (!table) continue
			for (const { id: column, source } of tableColumns(table)) {
				const rows = [...Array.isArray(table.table.rules) ? table.table.rules : [], ...Array.isArray(table.table.infeasible) ? table.table.infeasible : []] as readonly { when?: Readonly<Record<string, StoredCell>> }[]
				const numbers = rows.flatMap(row => row.when?.[column] === undefined ? [] : cellConditions(row.when[column]).flatMap(condition => isRecord(condition) ? Object.values(condition) : [condition])).filter(isDecimalString)
				// 每一格也是一個比較（D566「看哪些比較式」）；要比的只有數字，其他型別的值全部放得下。
				const type = columnType(world, source)
				if (type && isNumeric(type) && typeof source.output !== 'string') {
					const cells = new Map<string, readonly [op: string, value: string]>()
					for (const condition of rows.flatMap(row => row.when?.[column] === undefined ? [] : cellConditions(row.when[column]))) for (const [op, value] of isRecord(condition) ? Object.entries(condition) : [['eq', condition] as const]) if (isDecimalString(value)) cells.set(`${op} ${value}`, [op, value])
					for (const [op, value] of cells.values()) comparisons.push({ op, args: [source, literalOf(type as StoredScalarType, value)], items: undefined, scopes: [], context: { ...context, at: { ...context.at, table: id } }, claim: from })
				}
				if (numbers.length > 0) columns.push({ source, numbers, context: { ...context, at: { ...context.at, table: id } } })
			}
		}
	}

	for (const { operation, params, conditions, outcomes } of parts) {
		for (const part of conditions) follow(part.reads, { given: params, operation: operation.id, at: { operation: operation.id, rule: part.rule, ...(part.by === 'predicate' ? { predicate: part.predicate } : {}) } })
		for (const { outcome, given, limits, changes } of outcomes) {
			const base = { given, operation: operation.id, outcome: outcome.id }
			for (const limit of limits) follow(limit.reads, { ...base, at: { operation: operation.id, outcome: outcome.id, rule: limit.rule, predicate: limit.predicate } })
			for (const [noun, effects] of changes) {
				if (!relevant.nouns.has(noun)) continue
				for (const { rule, entry, reads } of effects) {
					const context: Context = { ...base, at: { operation: operation.id, outcome: outcome.id, rule, noun } }
					follow(reads, context)
					const target = nounPlace(world, noun)
					const put = (place: Place | undefined, value: unknown, items: Item | undefined) => {
						if (!place) return
						if (place.type?.type !== 'list' && place.type?.type !== 'record') return void store(place, { by: 'value', context, items, value })
						for (const steps of leaves(place.type)) {
							const inner = steps.reduce<Place | undefined>((at, step: Step) => at && placeField(world, at, step), place)
							let computed = false
							const found = origins(world, value, items, steps, [], () => { computed = true })
							if (inner) store(inner, { by: 'places', context, items, places: found, computed })
						}
					}
					const store = (place: Place, source: Source) => {
						const key = placeKey(place)
						places.set(key, place)
						sources.set(key, [...sources.get(key) ?? [], source])
					}
					const change = listChange(entry)
					if (!change) {
						body(entry, undefined, context)
						put(target, entry, undefined)
						continue
					}
					const item = itemOf(world, noun, MAPPED_ITEM)
					body([change.remove, change.change?.where, ...Object.values(change.change?.set ?? {})], item, context)
					body(change.add, undefined, context)
					const fields = (set: Readonly<Record<string, unknown>>, items?: Item) => {
						for (const [field, value] of Object.entries(set)) put(placeField(world, target, { id: field, key: undefined }), value, items)
					}
					fields(change.change?.set ?? {}, item)
					for (const added of change.add) if (isRecord(added) && isRecord(added.record)) fields(added.record)
				}
			}
		}
	}
	for (const event of relevant.environment) follow(event.reads, { given: NONE, at: { lifecycle: event.lifecycle, event: event.event } })
	const about: Context = { given: new Set(claimSubjects(claim.claim)), at: {} }
	for (const field of claimConditions(claim.claim)) body(claim.claim[field], undefined, about, field)
	follow(relevant.claim.reads, about, 'assert')

	const graph = definitionGraph(world)
	const placesOf = (node: unknown, items: Item | undefined, context: Context): readonly Place[] => {
		if (!isRecord(node)) return []
		if (typeof node.with === 'string') return [nounPlace(world, node.with)]
		// 這次給的蓋過由定義算出的。
		if (typeof node.noun === 'string' && context.given.has(node.noun) && node.follow === undefined) return [nounPlace(world, node.noun)]
		return origins(world, node, items)
	}
	const parents = (value: unknown, items: Item | undefined, context: Context, arithmetic = false, seen: readonly string[] = []): readonly Readonly<{ place: Place; arithmetic: boolean }>[] => {
		if (!isRecord(value) || isRecord(value.literal)) return []
		const into = (item: unknown, computed: boolean, inner = items) => parents(item, inner, context, arithmetic || computed, seen)
		if (typeof value.op === 'string') {
			if (value.op === 'if') return [...into(value.then, false), ...into(value.else, false)]
			// 筆數有上限，不會自己一直變大。
			if (value.op === 'count') return []
			if (readsList(value)) return into(value.of, value.op === 'sum', enter(world, value, items))
			const args = [...Array.isArray(value.args) ? value.args : [], ...value.arg === undefined ? [] : [value.arg]]
			return args.flatMap(item => into(item, ARITHMETIC_OPS.has(value.op)))
		}
		const computed = typeof value.noun === 'string' && !context.given.has(value.noun) ? graph.computed(value.noun) : undefined
		const formula = typeof value.formula === 'string' ? value.formula : computed?.kind === 'formula' ? computed.target : undefined
		if (formula !== undefined && value.follow === undefined) return seen.includes(formula) ? [] : parents(bodyOf(world, formula), undefined, context, arithmetic, [...seen, formula])
		return placesOf(value, items, context).map(place => ({ place, arithmetic }))
	}
	return { comparisons, sources, places, bodies, columns, parts, placesOf, parents }
}

/** 一個式子裡（包括 `where`、條件和引用的公式）讀到的每一個不再有欄位的地方；`given` 裡的也算。 */
export function readPlaces(world: ExpressionWorld, facts: Facts, value: unknown, items: Item | undefined, context: Context): readonly Place[] {
	const found = new Map<string, Place>()
	const seen = new Set<string>()
	const put = (place: Place) => {
		for (const steps of leaves(place.type)) {
			const inner = steps.reduce<Place | undefined>((at, step) => at && placeField(world, at, step), place)
			if (inner) found.set(placeKey(inner), inner)
		}
	}
	const look = (node: unknown, scope: Item | undefined): void => visit(world, node, scope, (inner, own) => {
		if (typeof inner.with === 'string') return put(nounPlace(world, inner.with))
		if (typeof inner.noun !== 'string' && typeof inner.field !== 'string' && typeof inner.formula !== 'string') {
			if (typeof inner.list === 'string' && inner.op === 'collect' && inner.of === undefined) put(nounPlace(world, inner.list))
			return
		}
		for (const place of facts.placesOf(inner, own, context)) put(place)
		const computed = typeof inner.noun === 'string' && !context.given.has(inner.noun) ? definitionGraph(world).computed(inner.noun) : undefined
		const formula = typeof inner.formula === 'string' ? inner.formula : computed?.kind === 'formula' ? computed.target : undefined
		if (formula === undefined || seen.has(formula)) return
		seen.add(formula)
		look(bodyOf(world, formula), undefined)
	})
	look(value, items)
	return [...found.values()]
}

/** 一欄的型別：名詞、公式、輸出的；其他是 undefined。 */
function columnType(world: ExpressionWorld, source: Readonly<Record<string, unknown>>): StoredNounType | StoredFieldType | undefined {
	if (typeof source.noun === 'string') return world.noun(source.noun)?.type
	if (typeof source.output === 'string') return worldOutputs(world).get(source.output)?.type
	const formula = typeof source.formula === 'string' ? world.definition(source.formula)?.element.formula : undefined
	return formula && formulaValueType(world, formula)
}

/** 有加減的數字。 */
export const isNumber = (place: Place): boolean => isNumeric(place.type)
