import { isRecord } from '../../../domain/validation'
import { claimConditions, claimReferences, claimSubjects, happensWith, isHappens, type ClaimCondition, type RuleClaim } from '../claim-format'
import { literalOf } from '../choice-terms'
import { cellConditions, isDecimalString, type StoredCell } from '../decision-table'
import { definitionGraph } from '../definition-graph'
import { formulaValueType } from '../expression-compile'
import { worldOutputs, type ExpressionWorld } from '../expression-world'
import { listChange, MAPPED_ITEM } from '../list-map'
import { readsList, type StoredFieldType, type StoredNounType, type StoredScalarType } from '../noun-type'
import { nounUses } from '../operation-returns'
import { INITIAL_FIELD, OUTSIDE_FIELD } from '../noun-state'
import { isNumeric, minus, numberOf, over, plus, roundings, times, type Rational } from './numbers'
import { operationParts, type OperationParts } from './parts'
import { readsOf, tableColumns, type Reads } from './reads'
import type { Reason } from './reasons'
import type { Relevant } from './relevant'
import { bodyOf } from './subjects'
import { enter, itemOf, leaves, nounPlace, origins, placeField, placeKey, stepsOf, visit, type Item, type Place, type Step } from './terms'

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

/** 存進一個地方的一個式子。不是純量的式子（整份換掉的清單、一筆 `record`）時是裡面的一個欄位（{@link Part}）。 */
export type Source = Readonly<{ context: Context; items: Item | undefined; value: unknown } & (Readonly<{ by: 'value' }> | Readonly<{ by: 'places' } & Part>)>

/** 整筆 `record` 或整份清單的式子裡，一個欄位的值：原封不動來自哪些地方，和寫死、算出來的式子。`computed` 是有這種式子，或由條件決定用哪一支。 */
export type Part = Readonly<{ places: readonly Place[]; written: readonly Readonly<{ value: unknown; items: Item | undefined }>[]; computed: boolean }>

/** 一個式子的值從哪裡算出來；`arithmetic` 是加減乘除過的。 */
export type Parent = Readonly<{ place: Place; arithmetic: boolean }>

export type Facts = Readonly<{
	comparisons: readonly Comparison[]
	/** 地方（`placeKey`）→ 存進去的每一個式子。 */
	sources: ReadonlyMap<string, readonly Source[]>
	places: ReadonlyMap<string, Place>
	/** 每一段運算式（和讀得到的那一筆）；決策表的格子不在裡面。`stored` 是 `effect` 存進去的值，其他的是拿來判斷、比較的，或公式。 */
	bodies: readonly Readonly<{ value: unknown; items: Item | undefined; context: Context; stored: boolean }>[]
	/** 決策表每一欄的來源，不分型別。 */
	sourced: readonly Readonly<{ source: Readonly<Record<string, unknown>>; context: Context }>[]
	/** 決策表的數字欄：來源和格子裡的每一個數。 */
	columns: readonly Readonly<{ source: Readonly<Record<string, unknown>>; numbers: readonly string[]; context: Context }>[]
	/** 決策表的輸出寫死的每一個值；當成數字看時，不是數字的略過。 */
	outputs: readonly Fixed[]
	parts: readonly OperationParts[]
	/** 一個讀值的節點讀到的地方；`given` 是這次給的。讀不出是哪裡的是空的。 */
	placesOf: (node: unknown, items: Item | undefined, context: Context) => readonly Place[]
	/** 一個式子的值由哪些地方的值算出來，可能重複。`if` 的條件不算。 */
	parents: (value: unknown, items: Item | undefined, context: Context) => readonly Parent[]
}>

export const COMPARISON_OPS: ReadonlySet<unknown> = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'subset'])
export const ARITHMETIC_OPS: ReadonlySet<unknown> = new Set(['add', 'sub', 'mul', 'div', 'round'])
const NONE: ReadonlySet<string> = new Set()

/** 這次給的或挑的，讀不讀得到差別：條件、`choices` 的限制、相關的 `effect`，和主張的 `with` 讀到的（17 §5.1「沒有地方讀的參數」）。 */
export function givenRead(facts: Pick<Facts, 'comparisons'>, relevant: Pick<Relevant, 'nouns'>, { operation, conditions, outcomes }: OperationParts): ReadonlySet<string> {
	const found = new Set<string>()
	for (const reads of [...conditions.map(part => part.reads), ...outcomes.flatMap(part => [...part.limits.map(limit => limit.reads), ...[...part.changes].flatMap(([changed, effects]) => relevant.nouns.has(changed) ? effects.map(effect => effect.reads) : [])])]) for (const id of reads.given) found.add(id)
	for (const { args } of facts.comparisons) for (const arg of args) if (isRecord(arg) && typeof arg.with === 'string' && arg.operation === operation.id) found.add(arg.with)
	return found
}

/** 整個執行中都不會變、而且寫了值的：設定（17 §4）。 */
export function isSetting(world: ExpressionWorld, noun: string): boolean {
	const data = world.noun(noun)?.data
	return data !== undefined && Object.hasOwn(data, INITIAL_FIELD) && data[OUTSIDE_FIELD] !== 'free' && !nounUses(world).changes.has(noun)
}

export function factsOf(world: ExpressionWorld, relevant: Pick<Relevant, 'operations' | 'nouns' | 'environment'>, claim: RuleClaim): Facts {
	const parts = [...relevant.operations.keys()].flatMap(id => operationParts(world, id) ?? [])
	const comparisons: Comparison[] = []
	const bodies: { value: unknown; items: Item | undefined; context: Context; stored: boolean }[] = []
	const sourced: { source: Readonly<Record<string, unknown>>; context: Context }[] = []
	const columns: { source: Readonly<Record<string, unknown>>; numbers: readonly string[]; context: Context }[] = []
	const outputs = new Map<string, readonly Fixed[]>()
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
	const body = (value: unknown, items: Item | undefined, context: Context, from?: ClaimCondition, stored = false) => {
		bodies.push({ value, items, context, stored })
		walk(value, items, [], context, from)
	}
	/** 一段規格讀到的公式、Predicate 和決策表，各自看一次。 */
	const follow = ({ definitions, tables }: Pick<Reads, 'definitions' | 'tables'>, context: Context, from?: ClaimCondition) => {
		for (const id of definitions) body(bodyOf(world, id), undefined, context, from)
		for (const id of tables) {
			const table = world.decisionTable(id)
			if (!table) continue
			for (const [output, own] of worldOutputs(world)) if (own.table.id === id) outputs.set(output, outputValues(world, output))
			for (const { id: column, source } of tableColumns(table)) {
				sourced.push({ source, context })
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
						// 整筆寫出來的 record，每個欄位各看各的，才看得出是自己加減。
						if (place.type.type === 'record' && isRecord(value) && isRecord(value.record)) {
							for (const [field, item] of Object.entries(value.record)) put(placeField(world, place, { id: field, key: undefined }), item, items)
							return
						}
						for (const steps of leaves(place.type)) {
							const inner = steps.reduce<Place | undefined>((at, step: Step) => at && placeField(world, at, step), place)
							if (inner) store(inner, { by: 'places', context, items, value, ...partOf(world, value, items, context, steps) })
						}
					}
					const store = (place: Place, source: Source) => {
						const key = placeKey(place)
						places.set(key, place)
						sources.set(key, [...sources.get(key) ?? [], source])
					}
					const change = listChange(entry)
					if (!change) {
						body(entry, undefined, context, undefined, true)
						put(target, entry, undefined)
						continue
					}
					const item = itemOf(world, noun, MAPPED_ITEM)
					body([change.remove, change.change?.where], item, context)
					body(Object.values(change.change?.set ?? {}), item, context, undefined, true)
					body(change.add, undefined, context, undefined, true)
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
	// 經過公式、Predicate 讀到的，也算是那一個條件的：門檻只看其中幾個條件（17 §5.1）。
	for (const field of claimConditions(claim.claim)) follow(readsOf(world, [{ references: claimReferences(claim, [field]) }], about.given), about, field)

	const placesOf = (node: unknown, items: Item | undefined, context: Context): readonly Place[] => {
		if (!isRecord(node)) return []
		if (typeof node.with === 'string') return [nounPlace(world, node.with)]
		// 這次給的蓋過由定義算出的。
		if (typeof node.noun === 'string' && context.given.has(node.noun) && node.follow === undefined) return [nounPlace(world, node.noun)]
		return origins(world, node, items)
	}
	/** `known` 是這一題走過的公式：每一個只走一次、重複的地方只留一個，不然一串公式各讀前一個兩次時，每一層多一倍。繞圈的是 B 級的錯，不往下走。 */
	const parents = (value: unknown, items: Item | undefined, context: Context, arithmetic = false, known = new Map<string, readonly Parent[]>()): readonly Parent[] => {
		if (!isRecord(value) || isRecord(value.literal)) return []
		const into = (item: unknown, computed: boolean, inner = items) => parents(item, inner, context, arithmetic || computed, known)
		if (typeof value.op === 'string') {
			if (value.op === 'if') return [...into(value.then, false), ...into(value.else, false)]
			// 筆數有上限，不會自己一直變大。
			if (value.op === 'count') return []
			if (readsList(value)) return into(value.of, value.op === 'sum', enter(world, value, items))
			const args = [...Array.isArray(value.args) ? value.args : [], ...value.arg === undefined ? [] : [value.arg]]
			return args.flatMap(item => into(item, ARITHMETIC_OPS.has(value.op)))
		}
		const own = referenceOf(world, value, context.given)
		if (own?.kind === 'formula' && value.follow === undefined) {
			const key = `${arithmetic} ${own.target}`
			let found = known.get(key)
			if (!found) {
				known.set(key, [])
				found = [...new Map(parents(bodyOf(world, own.target), undefined, context, arithmetic, known).map(item => [`${item.arithmetic} ${placeKey(item.place)}`, item])).values()]
				known.set(key, found)
			}
			return found
		}
		return placesOf(value, items, context).map(place => ({ place, arithmetic }))
	}
	return { comparisons, sources, places, bodies, sourced, columns, outputs: [...outputs.values()].flat(), parts, placesOf, parents }
}

export type Reference = Readonly<{ kind: 'formula' | 'predicate' | 'output'; target: string }>

/** 一個節點的值照哪一個定義算：引用的公式、Predicate、決策表的輸出，或名詞的 `definedBy`。這次給的名詞蓋過它的定義。 */
export function referenceOf(world: ExpressionWorld, node: Readonly<Record<string, unknown>>, given: ReadonlySet<string>): Reference | undefined {
	for (const kind of ['formula', 'predicate', 'output'] as const) if (typeof node[kind] === 'string') return { kind, target: node[kind] }
	const computed = typeof node.noun === 'string' && !given.has(node.noun) ? definitionGraph(world).computed(node.noun) : undefined
	return computed && { kind: computed.kind, target: computed.target }
}

/** 一個固定的值；集合的每一項各自列。 */
export type Fixed = Readonly<{ type: unknown; value: unknown }>

function literalValues(literal: Readonly<Record<string, unknown>>): readonly Fixed[] {
	return Array.isArray(literal.values) ? literal.values.map(value => ({ type: literal.of, value })) : [{ type: literal.type, value: literal.value }]
}

/**
 * 一個式子裡寫死的每一個值，也走進公式、`definedBy`（公式再讀公式也算）和決策表的輸出。`if` 的條件、`where` 裡的也列：多試一個值不會說錯，少一個會。
 */
export function fixedValues(world: ExpressionWorld, value: unknown, items: Item | undefined, given: ReadonlySet<string>): readonly Fixed[] {
	const found: Fixed[] = []
	visitThrough(world, value, items, given, 'value', (node) => {
		if (isRecord(node.literal)) found.push(...literalValues(node.literal))
		const to = referenceOf(world, node, given)
		if (to?.kind === 'output') found.push(...outputValues(world, to.target))
	})
	return found
}

/** 一個固定的數最多算出幾個。 */
const MOST_AMOUNTS = 1_000

/**
 * 一個式子不讀會變的值時，算出來可能是哪些數：`if` 的每一支、決策表輸出的每一列都算，進位的上下兩個都算，所以只會多、不會少。`open` 是還有一部分讀到別的（那一部分不在 `found` 裡），`many` 是太多、沒有全部列出來。
 */
export type Amounts = Readonly<{ found: readonly Rational[]; open: boolean; many: boolean }>
export function amountsOf(world: ExpressionWorld, value: unknown, given: ReadonlySet<string>, known = new Map<string, Amounts>()): Amounts {
	const OPEN: Amounts = { found: [], open: true, many: false }
	const listed = (values: readonly Rational[], open = false, many = false): Amounts => {
		const found = [...new Map(values.map(item => [`${item.top}/${item.bottom}`, item])).values()]
		return { found: found.slice(0, MOST_AMOUNTS), open, many: many || found.length > MOST_AMOUNTS }
	}
	if (!isRecord(value)) return OPEN
	if (isRecord(value.literal)) return listed(literalValues(value.literal).flatMap(item => numberOf(item.value) ?? []))
	const amounts = (item: unknown) => amountsOf(world, item, given, known)
	if (value.op === undefined) {
		const to = value.follow === undefined ? referenceOf(world, value, given) : undefined
		if (to?.kind === 'output') return listed(outputValues(world, to.target).flatMap(item => numberOf(item.value) ?? []))
		if (to?.kind !== 'formula') return OPEN
		// 同一個公式只算一次；繞圈的是 B 級的錯，不往下算。
		if (!known.has(to.target)) {
			known.set(to.target, OPEN)
			known.set(to.target, amountsOf(world, bodyOf(world, to.target), given, known))
		}
		return known.get(to.target)!
	}
	const args = value.op === 'if' ? [value.then, value.else] : value.op === 'round' ? [value.arg] : Array.isArray(value.args) ? value.args : []
	const parts = args.map(amounts)
	const many = parts.some(part => part.many)
	// 給出來的就是其中一個。
	if (value.op === 'if' || value.op === 'coalesce' || value.op === 'min' || value.op === 'max') return listed(parts.flatMap(part => part.found), parts.some(part => part.open), many)
	const [left, right] = parts
	if (!left || left.open || right?.open) return OPEN
	const rounded = (item: Rational): readonly Rational[] => typeof value.scale === 'number' ? roundings(item, value.scale) : [item]
	if (value.op === 'round') return listed(left.found.flatMap(rounded), false, many)
	if (!right || (value.op !== 'add' && value.op !== 'sub' && value.op !== 'mul' && value.op !== 'div')) return OPEN
	if (left.found.length * right.found.length > MOST_AMOUNTS) return { found: [], open: false, many: true }
	const { op } = value
	return listed(left.found.flatMap(one => right.found.flatMap(other => op === 'add' ? [plus(one, other)] : op === 'sub' ? [plus(one, minus(other))] : op === 'mul' ? rounded(times(one, other)) : other.top === 0n ? [] : rounded(over(one, other)))), false, many)
}

/**
 * 給出來的是不是算出來的數，而且說不出是哪幾個：`count`、`sum`，和讀到別的東西的加減。不是哪一個名詞存著的，也沒有寫在規格裡，可能剛好等於任何一個整數的編號。
 */
export function computesNumber(world: ExpressionWorld, value: unknown, given: ReadonlySet<string>, seen: ReadonlySet<string> = new Set()): boolean {
	if (Array.isArray(value)) return value.some(item => computesNumber(world, item, given, seen))
	if (!isRecord(value) || isRecord(value.literal)) return false
	const within = (item: unknown) => computesNumber(world, item, given, seen)
	if (isRecord(value.record)) return Object.values(value.record).some(within)
	if (value.op === undefined) {
		const to = value.follow === undefined ? referenceOf(world, value, given) : undefined
		return to?.kind === 'formula' && !seen.has(to.target) && computesNumber(world, bodyOf(world, to.target), given, new Set([...seen, to.target]))
	}
	if (value.op === 'count' || value.op === 'sum' || ARITHMETIC_OPS.has(value.op)) return amountsOf(world, value, given).open
	// 給出來的是其中一個；`if` 的條件只決定選哪一支。
	return [value.then, value.else, value.args, value.of].some(within)
}

/** 決策表的一個輸出，每一列寫死的值。 */
export function outputValues(world: ExpressionWorld, id: string): readonly Fixed[] {
	const output = worldOutputs(world).get(id)
	const rows = output?.table.table.rules
	return (Array.isArray(rows) ? rows : []).flatMap(row => isRecord(row) && isRecord(row.then) && row.then[id] !== undefined ? [{ type: output?.type?.type, value: row.then[id] }] : [])
}

/** 整筆 `record` 或整份清單的式子裡，走 `steps` 到的那個欄位。 */
function partOf(world: ExpressionWorld, value: unknown, items: Item | undefined, context: Context, steps: readonly Step[]): Part {
	const given = isRecord(value) ? [value.with, value.noun].find(noun => typeof noun === 'string' && (noun === value.with || context.given.has(noun))) as string | undefined : undefined
	if (given !== undefined) {
		const place = [...stepsOf(world, (value as Readonly<Record<string, unknown>>).follow), ...steps].reduce<Place | undefined>((at, step) => at && placeField(world, at, step), nounPlace(world, given))
		return { places: place ? [place] : [], written: [], computed: false }
	}
	const written: { value: unknown; items: Item | undefined }[] = []
	let computed = false
	const places = origins(world, value, items, steps, [], (part, own, condition) => {
		computed = true
		if (!condition) written.push({ value: part, items: own })
	})
	return { places, written, computed }
}

/**
 * 一個比較的每一邊是整筆 `record` 或整份清單時，裡面的每一個欄位各是一個比較（17 §5.1）：每一項是一個欄位，裡面是每一邊的那個欄位。純量的比較是空的。
 */
export function wholeParts(world: ExpressionWorld, facts: Pick<Facts, 'placesOf'>, { args, items, context }: Pick<Comparison, 'args' | 'items' | 'context'>): readonly (readonly Part[])[] {
	const known = new Map<string, readonly (readonly Step[])[]>()
	const shape = (value: unknown, own: Item | undefined): readonly (readonly Step[])[] => {
		if (!isRecord(value) || isRecord(value.literal)) return []
		if (isRecord(value.record)) return Object.entries(value.record).flatMap(([id, item]) => {
			const step: Step = { id, key: world.fieldOf(id)?.key }
			const rest = shape(item, own)
			return rest.length === 0 ? [[step]] : rest.map(steps => [step, ...steps])
		})
		if (value.op === 'if') return [value.then, value.else].flatMap(branch => shape(branch, own))
		if (value.op === 'collect' && value.of !== undefined) return shape(value.of, enter(world, value, own))
		if (Array.isArray(value.args)) return value.args.flatMap(item => shape(item, own))
		const to = value.follow === undefined ? referenceOf(world, value, context.given) : undefined
		if (to?.kind === 'formula') {
			if (!known.has(to.target)) {
				known.set(to.target, [])
				known.set(to.target, shape(bodyOf(world, to.target), undefined))
			}
			return known.get(to.target)!
		}
		return facts.placesOf(value, own, context).flatMap(place => leaves(place.type)).filter(steps => steps.length > 0)
	}
	// 兩邊的型別可能不同，欄位用 `key` 對（{@link placeField}）。
	const found = new Map(args.flatMap(arg => shape(arg, items)).map(steps => [JSON.stringify(steps.map(step => step.key ?? step.id)), steps]))
	return [...found.values()].map(steps => args.map(arg => partOf(world, arg, items, context, steps)))
}

const partsOf = new WeakMap<Comparison | Source, readonly (readonly Part[])[]>()

/** 一個純量的式子當成一格：式子自己，和它原封不動給出來的、算出來的部分。從算出來的 `record` 讀一個欄位時，要走進去才看得到。 */
function partOfScalar(world: ExpressionWorld, value: unknown, items: Item | undefined, context: Context): Part {
	const own = partOf(world, value, items, context, [])
	return { ...own, written: [{ value, items }, ...own.written] }
}

/**
 * 一個比較實際上比了哪幾對：整筆 `record`、整份清單是每一個欄位一對（{@link wholeParts}），其他的就是它自己。**要看「拿什麼和什麼比」的地方都用這一個**，不要直接看 `args`：整筆比的時候，`args` 裡看不到是哪一個欄位。
 */
export function comparedParts(world: ExpressionWorld, facts: Pick<Facts, 'placesOf'>, comparison: Comparison): readonly (readonly Part[])[] {
	let found = partsOf.get(comparison)
	if (!found) {
		const whole = wholeParts(world, facts, comparison)
		found = whole.length > 0 ? whole : [comparison.args.map(arg => partOfScalar(world, arg, comparison.items, comparison.context))]
		partsOf.set(comparison, found)
	}
	return found
}

/** 存進一個地方的是什麼，不分是直接寫的純量，還是整筆 `record`、整份清單裡的一個欄位。 */
export function storedPart(world: ExpressionWorld, source: Source): Part {
	if (source.by === 'places') return source
	let found = partsOf.get(source)
	if (!found) partsOf.set(source, found = [[partOfScalar(world, source.value, source.items, source.context)]])
	return found[0]![0]!
}

/** 一格的值由哪些地方的值算出來，可能重複；`arithmetic` 是加減乘除過的。 */
export const partParents = (facts: Pick<Facts, 'parents'>, { places, written }: Part, context: Context): readonly Parent[] => [...places.map(place => ({ place, arithmetic: false })), ...written.flatMap(({ value, items }) => facts.parents(value, items, context))]

/** 一格裡有算出來的數，而且說不出是哪幾個（{@link computesNumber}）。 */
export const partComputes = (world: ExpressionWorld, { written }: Part, { given }: Context): boolean => written.some(({ value }) => computesNumber(world, value, given))

/** 一個讀值的節點剛好就是哪一個地方的值；還有別的可能（另一支、算出來的）時是 undefined。 */
export function exactPlace(world: ExpressionWorld, node: unknown, items: Item | undefined, context: Context): Place | undefined {
	const { places, written } = partOf(world, node, items, context, [])
	return places.length === 1 && written.length === 0 ? places[0] : undefined
}

/** 走進引用時走多深：`value` 只走公式（值從那裡來），`all` 連 Predicate 和決策表的每一欄也走。 */
export type Depth = 'value' | 'all'

/**
 * 看過一個式子裡的每一個節點，也走進它引用的定義（每一個只走一次）：同一題直接寫、寫在公式、`definedBy`、Predicate 或決策表裡，看到的要一樣。收集「讀到什麼」的地方都用這一個。
 *
 * Predicate 和決策表的格子裡的比較，{@link factsOf} 已經各自列成一個比較；所以要看「這個比較拿什麼去比」時用 `value`，不把別的比較讀到的也算進來。要看「什麼會讓它改變」時用 `all`。
 */
export function visitThrough(world: ExpressionWorld, value: unknown, items: Item | undefined, given: ReadonlySet<string>, depth: Depth, seen: (node: Readonly<Record<string, unknown>>, items: Item | undefined) => void): void {
	const done = new Set<string>()
	const look = (part: unknown, scope: Item | undefined): void => visit(world, part, scope, (node, own) => {
		seen(node, own)
		const to = referenceOf(world, node, given)
		if (!to || done.has(to.target) || (depth === 'value' && to.kind !== 'formula')) return
		done.add(to.target)
		if (to.kind !== 'output') return look(bodyOf(world, to.target), undefined)
		const table = worldOutputs(world).get(to.target)?.table
		for (const { source } of table ? tableColumns(table) : []) look(source, undefined)
	})
	look(value, items)
}

/** 一個式子裡（包括 `where`、條件和引用的定義）讀到的每一個不再有欄位的地方；`given` 裡的也算。 */
export function readPlaces(world: ExpressionWorld, facts: Facts, value: unknown, items: Item | undefined, context: Context, depth: Depth = 'value'): readonly Place[] {
	const found = new Map<string, Place>()
	const put = (place: Place) => {
		for (const steps of leaves(place.type)) {
			const inner = steps.reduce<Place | undefined>((at, step) => at && placeField(world, at, step), place)
			if (inner) found.set(placeKey(inner), inner)
		}
	}
	visitThrough(world, value, items, context.given, depth, (inner, own) => {
		if (typeof inner.with === 'string') return put(nounPlace(world, inner.with))
		if (typeof inner.noun !== 'string' && typeof inner.field !== 'string' && typeof inner.formula !== 'string') {
			if (typeof inner.list === 'string' && inner.op === 'collect' && inner.of === undefined) put(nounPlace(world, inner.list))
			return
		}
		for (const place of facts.placesOf(inner, own, context)) put(place)
	})
	return [...found.values()]
}

/** 一欄的型別：名詞、公式、輸出的；其他是 undefined。 */
export function columnType(world: ExpressionWorld, source: Readonly<Record<string, unknown>>): StoredNounType | StoredFieldType | undefined {
	if (typeof source.noun === 'string') return world.noun(source.noun)?.type
	if (typeof source.output === 'string') return worldOutputs(world).get(source.output)?.type
	const formula = typeof source.formula === 'string' ? world.definition(source.formula)?.element.formula : undefined
	return formula && formulaValueType(world, formula)
}

/** 有加減的數字。 */
export const isNumber = (place: Place): boolean => isNumeric(place.type)
