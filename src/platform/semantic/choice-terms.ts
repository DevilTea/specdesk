import { isRecord } from '../../domain/validation'
import { valueDefined } from './definedness'
import { definitionGraph } from './definition-graph'
import { closureOf } from './expression-compile'
import type { ExpressionReference } from './expression-format'
import { formulaValueType, type ExpressionWorld } from './expression-world'
import { isFieldForm, isPositionForm, readsList, type StoredFieldType, type StoredListType, type StoredNounType, type StoredScalarType } from './noun-type'
import { readsNoun, resolvesTo } from './operation-choices'
import { allOf, anyOf, FALSE, isPresent, notOf, TRUE } from './stored-conditions'

/**
 * 「系統挑的值」的候選（`choice-checks.ts` 的「挑不到」檢查用）：把限制裡挑的名詞換成一個看得到的值，得到一個不讀它的條件（存放格式的 Predicate），成立時就代表挑得到。
 *
 * - **換掉名詞**（{@link substituted}）：沿公式、Predicate、由定義算出的名詞一路展開。逐筆的運算裡不能引用具名的 Predicate，所以在裡面的也展開；每一層的代號都換成新的，不會和外面的撞名。
 *   經決策表的輸出、清單公式讀到它，或沿 `follow` 讀它裡面的欄位時寫不出來（{@link Unwritable}）。
 * - **夠遠的值**（`limit`）：限制只拿它和別的值比，而且它的型別可取的值比那些值多時，一定挑得到一個比全部都大（`high`）、都小（`low`），或和全部都不同（`other`）的值；每個比較換成那時的答案。
 * - 每個候選先問換上的值有沒有、在不在型別的範圍裡，才問限制，所以候選本身不會求不出值（限制也先問過自己求不求得出，`definedness.ts`）。
 */

/** 限制裡讀到挑的名詞的地方寫不成候選。 */
export class Unwritable extends Error {}

type Limit = 'high' | 'low' | 'other'
/** 換上的值：一個運算式（`placed` 是讀外面那一筆的，代號已經寫好）、沒有值，或一個夠遠的值（`capacity` 是型別可取的值有幾個，沒有上限時沒有）。 */
export type Term = Readonly<{ node: unknown; placed?: true }> | Readonly<{ absent: true }> | Readonly<{ limit: Limit; capacity?: bigint }>

type Level = Readonly<{ as: unknown; name: string; outer?: Level }>

/** 這麼多種值（2^63）用不完：清單沒有寫筆數上限時也算。 */
const INEXHAUSTIBLE = 1n << 63n
const COMPARISONS: Readonly<Record<string, Readonly<Record<'high' | 'low', boolean>>>> = { eq: { high: false, low: false }, neq: { high: true, low: true }, gt: { high: true, low: false }, gte: { high: true, low: false }, lt: { high: false, low: true }, lte: { high: false, low: true } }
const FLIPPED: Readonly<Record<string, string>> = { eq: 'eq', neq: 'neq', gt: 'lt', gte: 'lte', lt: 'gt', lte: 'gte' }

/**
 * `value` 裡的名詞換成 `terms`；寫不出來時丟 {@link Unwritable}。`inItem` 是結果要放在一筆裡面。`opened` 是拿掉的 `exists` 和外面那一筆的代號：「有一筆的欄位等於挑的值，而且…」換成「外面那一筆…」，
 * 條件只會更嚴。`against` 收集和夠遠的值比的每一個值，所以有它時已經確定的 `all`、`any` 後面也要看。
 */
export function substituted(world: ExpressionWorld, value: unknown, terms: ReadonlyMap<string, Term>, inItem = false, opened: ReadonlyMap<unknown, string> = new Map(), against?: unknown[]): unknown {
	let names = 0
	let expanded = 0
	/** 和夠遠的值比的值最多幾個；不知道時是 undefined。 */
	let compared: bigint | undefined = 0n
	const graph = definitionGraph(world)
	const reads = (node: unknown) => [...terms.keys()].some(noun => readsNoun(world, node, noun))
	const definition = (id: string, inside: boolean, weight: bigint | undefined): unknown => {
		if (++expanded > 200) throw new Unwritable('the limits are too large to write out')
		const element = world.definition(id)?.element
		if (element?.predicate) return visit(element.predicate.predicate, undefined, inside, weight)
		if (!element?.formula || formulaValueType(world, element.formula)?.type === 'list') throw new Unwritable('a list formula reads the picked value')
		return visit(element.formula.expression, undefined, inside, weight)
	}
	const termOf = (node: unknown): Term | undefined => {
		for (const [noun, term] of terms) if (resolvesTo(world, node, noun)) return term
		return undefined
	}
	const compare = (op: string, args: readonly unknown[], weight: bigint | undefined): unknown => {
		const sides = args.map(termOf)
		const far = sides.findIndex(term => term !== undefined && 'limit' in term)
		if (far < 0) return undefined
		const { limit } = sides[far] as Extract<Term, { limit: Limit }>
		const other = sides[1 - far]
		if (other !== undefined && 'limit' in other) {
			// 兩個都是夠遠的值：可以挑得不同，誰大誰小不知道。
			if (op !== 'eq' && op !== 'neq') throw new Unwritable('two picked values are compared by size')
			compared = compared === undefined || weight === undefined ? undefined : compared + weight
			against?.push(other)
			return op === 'neq' ? TRUE : FALSE
		}
		against?.push(args[1 - far])
		if (other === undefined && reads(args[1 - far])) throw new Unwritable('the picked value is on both sides of a comparison')
		if (limit === 'other' && op !== 'eq' && op !== 'neq') throw new Unwritable('the picked value is compared by size')
		compared = compared === undefined || weight === undefined ? undefined : compared + weight
		return COMPARISONS[far === 0 ? op : FLIPPED[op]!]![limit === 'other' ? 'high' : limit] ? TRUE : FALSE
	}
	const visit = (node: unknown, level: Level | undefined, inside: boolean, weight: bigint | undefined): unknown => {
		const next = (item: unknown) => visit(item, level, inside, weight)
		if (Array.isArray(node)) return node.map(next)
		if (!isRecord(node) || isRecord(node.literal) || node.state !== undefined || node.absent === true) return node
		if (isPositionForm(node)) return { position: levelOf(level, node.position).name }
		if (isFieldForm(node)) {
			const { of, ...field } = node
			return { ...field, of: levelOf(level, of).name }
		}
		if (typeof node.op !== 'string') {
			if (isRecord(node.record)) return { ...node, record: Object.fromEntries(Object.entries(node.record).map(([field, item]) => [field, next(item)])) }
			if (typeof node.output === 'string') {
				if (reads(node)) throw new Unwritable('a decision table reads the picked value')
				return node
			}
			if (typeof node.noun === 'string') {
				const term = terms.get(node.noun)
				if (term) {
					if (node.follow !== undefined || !('node' in term)) throw new Unwritable('the limits use the picked value in a way that cannot be written out')
					return term.placed ? term.node : visit(term.node, undefined, inside, weight)
				}
				const computed = graph.computed(node.noun)
				if (!computed || (!reads(node) && !(inside && computed.kind === 'predicate'))) return node
				if (computed.kind === 'output' || node.follow !== undefined) throw new Unwritable('the limits read the picked value through a record or a decision table')
				return definition(computed.target, inside, weight)
			}
			if (typeof node.formula === 'string') {
				if (!reads(node)) return node
				if (node.follow !== undefined) throw new Unwritable('the limits read the picked value through a record')
				return definition(node.formula, inside, weight)
			}
			if (typeof node.predicate === 'string') return inside || reads(node) ? definition(node.predicate, inside, weight) : node
			return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, next(item)]))
		}
		const args = Array.isArray(node.args) ? node.args as readonly unknown[] : []
		if (node.op === 'all' || node.op === 'any') {
			// 前面的確定了，後面的不求：後面可能讀到沒有的值。
			const [stop, join] = node.op === 'all' ? [FALSE, allOf] as const : [TRUE, anyOf] as const
			const parts: unknown[] = []
			for (const item of args) {
				const part = next(item)
				parts.push(part)
				if (part === stop && !against) break
			}
			return join(parts)
		}
		if (node.op === 'not') return notOf(next(args[0]))
		if (node.op === 'isPresent') {
			const term = termOf(args[0])
			if (term) return 'absent' in term ? FALSE : TRUE
		}
		if (Object.hasOwn(COMPARISONS, node.op) && args.length === 2) {
			const answer = compare(node.op, args, weight)
			if (answer !== undefined) return answer
		}
		if (node.op === 'in' && Array.isArray(args[1])) {
			const answers = (args[1] as readonly unknown[]).map(option => compare('eq', [args[0], option], weight))
			if (answers.every(answer => answer !== undefined)) return anyOf(answers)
			if (answers.some(answer => answer !== undefined)) throw new Unwritable('the limits use the picked value in a way that cannot be written out')
		}
		if (node.op === 'eq' && args.length === 2) {
			// 換完兩邊是同一個值：候選先問過它有沒有值。
			const [left, right] = args.map(next)
			return JSON.stringify(left) === JSON.stringify(right) ? TRUE : { ...node, args: [left, right] }
		}
		const alias = opened.get(node)
		if (alias !== undefined) return visit(node.holds, { as: node.as, name: alias, ...(level ? { outer: level } : {}) }, true, weight)
		if (!readsList(node)) return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, next(item)]))
		const { list, as, ...rest } = node
		if (typeof list !== 'string' && isRecord(list) && typeof list.formula === 'string' && reads(list)) throw new Unwritable('a list formula reads the picked value')
		const inner: Level = { as, name: `each${++names}`, ...(level ? { outer: level } : {}) }
		const items = maxItemsOf(world, list)
		const each = weight === undefined || items === undefined ? undefined : weight * BigInt(items)
		const parts = Object.fromEntries(Object.entries(rest).map(([key, item]) => [key, visit(item, inner, true, each)]))
		if ((node.op === 'forall' && parts.holds === TRUE) || (node.op === 'exists' && parts.holds === FALSE)) return parts.holds
		return { ...parts, list: next(list), as: inner.name }
	}
	const written = visit(value, undefined, inItem, 1n)
	for (const term of terms.values()) {
		if ('limit' in term && term.capacity !== undefined && term.capacity < INEXHAUSTIBLE && (compared === undefined || term.capacity <= compared)) throw new Unwritable('the picked value can run out')
	}
	return written
}

/** 沒有寫代號的讀最裡面的那一筆。 */
function levelOf(level: Level | undefined, as: unknown): Level {
	let found = level
	while (found && as !== undefined && found.as !== as) found = found.outer
	if (!found) throw new Unwritable('the limits read an item that is not there')
	return found
}

function maxItemsOf(world: ExpressionWorld, list: unknown): number | undefined {
	const type = typeof list === 'string' ? world.noun(list)?.type : isRecord(list) && typeof list.formula === 'string' ? formulaValueType(world, world.definition(list.formula)!.element.formula!) : undefined
	return type?.type === 'list' ? type.maxItems : undefined
}

// ---- 候選 ----

/** 一個名詞換上的值；`fits` 是有值、而且在它的型別的範圍裡，`item` 是值來自哪份清單的一筆（代號在裡面），`opened` 是限制裡找那一筆的 `exists`（{@link substituted}）。 */
type Placed = Readonly<{ term: Term; fits: unknown; item?: Readonly<{ list: string; as: string; opened?: unknown }> }>

/** 一個純量型別的字面值。 */
export function literalOf(type: StoredScalarType, value: string | boolean): unknown {
	const { currency, unit } = type as Readonly<{ currency?: string; unit?: unknown }>
	return { literal: { type: type.type, value, ...(currency === undefined ? {} : { currency }), ...(unit === undefined ? {} : { unit }) } }
}

const NUMERIC: ReadonlySet<string> = new Set(['integer', 'decimal', 'money'])
const ORDERED: ReadonlySet<string> = new Set([...NUMERIC, 'duration', 'instant'])

/** 型別裡另外問的部分：範圍，和有沒有值。 */
const ASKED_APART: ReadonlySet<string> = new Set(['min', 'max', 'maxLength', 'pattern', 'optional', 'onlyIf'])

/** 型別可以互相比、互相放的部分。 */
function kindKey(type: StoredFieldType | StoredNounType): string {
	return JSON.stringify(Object.entries(type).filter(([key]) => !ASKED_APART.has(key)).sort(([a], [b]) => a < b ? -1 : 1))
}

/** `from` 型別的一個值放進 `type` 的條件；看不出來時是 undefined。 */
function fitsType(type: StoredScalarType, from: StoredFieldType | StoredNounType, node: unknown, moved: boolean): unknown {
	if (kindKey(type) !== kindKey(from)) return undefined
	if (type.type === 'text' && from.type === 'text') return (type.pattern === undefined || type.pattern === from.pattern) && (type.maxLength === undefined || (from.maxLength !== undefined && from.maxLength <= type.maxLength)) ? TRUE : undefined
	return ORDERED.has(type.type) ? within(type, node, moved ? undefined : from) : undefined
}

function within(type: StoredScalarType, node: unknown, from?: unknown): unknown {
	const { min, max } = type as Readonly<{ min?: string; max?: string }>
	const source = (from ?? {}) as Readonly<{ min?: string; max?: string }>
	return allOf([
		...(min === undefined || source.min === min ? [] : [{ op: 'gte', args: [node, literalOf(type, min)] }]),
		...(max === undefined || source.max === max ? [] : [{ op: 'lte', args: [node, literalOf(type, max)] }]),
	])
}

/** 型別可取的值有幾個（至少）；沒有上限時是 undefined，看不出來時是 0。 */
function capacityOf(type: StoredScalarType): bigint | undefined {
	if (type.type === 'text') return type.pattern !== undefined ? 0n : type.maxLength === undefined ? undefined : 95n ** BigInt(Math.min(type.maxLength, 64))
	if (type.type === 'integer') return type.min === undefined || type.max === undefined ? undefined : BigInt(type.max) - BigInt(type.min) + 1n
	return 0n
}

/** 一定要成立的條件（`all` 的每一個，沿 Predicate 展開；逐筆的運算裡面不看）。 */
function conjuncts(world: ExpressionWorld, held: unknown, seen = new Set<string>()): readonly Readonly<Record<string, unknown>>[] {
	if (!isRecord(held)) return []
	if (typeof held.predicate === 'string') {
		if (seen.has(held.predicate)) return []
		seen.add(held.predicate)
		return conjuncts(world, world.definition(held.predicate)?.element.predicate?.predicate, seen)
	}
	return held.op === 'all' && Array.isArray(held.args) ? held.args.flatMap(item => conjuncts(world, item, seen)) : [held]
}

/** 限制裡「挑的名詞等於某個不讀挑的名詞的值」：那些值。 */
function equalTo(world: ExpressionWorld, noun: string, nouns: readonly string[], conditions: readonly Readonly<Record<string, unknown>>[]): readonly unknown[] {
	return conditions.flatMap((condition) => {
		const args = condition.op === 'eq' && Array.isArray(condition.args) ? condition.args as readonly unknown[] : []
		return [[args[0], args[1]], [args[1], args[0]]].flatMap(([mine, other]) => other !== undefined && resolvesTo(world, mine, noun) && !nouns.some(item => readsNoun(world, other, item)) ? [other] : [])
	})
}

/** 名詞的每一種候選值，好用的在前面。 */
function placesOf(world: ExpressionWorld, noun: string, nouns: readonly string[], held: unknown, read: Iterable<string>, as: string): readonly Placed[] {
	const type = world.noun(noun)?.type
	if (!type || type.type === 'list' || type.type === 'record') return []
	const found: Placed[] = []
	const given = (node: unknown, from: StoredFieldType | StoredNounType): unknown => from.optional ? isPresent(node) : TRUE
	if (NUMERIC.has(type.type)) {
		const { min, max } = type as Readonly<{ min?: string; max?: string }>
		if (max === undefined) found.push({ term: { limit: 'high' }, fits: TRUE })
		if (min === undefined) found.push({ term: { limit: 'low' }, fits: TRUE })
	}
	const capacity = capacityOf(type)
	if (capacity !== 0n && (type.type === 'text' || capacity !== undefined)) found.push({ term: { limit: 'other', ...(capacity === undefined ? {} : { capacity }) }, fits: TRUE })
	const required = conjuncts(world, held)
	for (const node of equalTo(world, noun, nouns, required)) {
		const from = declaredType(world, node)
		const range = from ? fitsType(type, from, node, false) : ORDERED.has(type.type) ? within(type, node) : undefined
		if (range !== undefined) found.push({ term: { node }, fits: allOf([valueDefined(world, node), range]) })
	}
	/** 值本身，整數另外加一、減一。 */
	const near = (node: unknown, from: StoredFieldType | StoredNounType, item?: Placed['item']) => {
		const same = fitsType(type, from, node, false)
		const placed = item ? { placed: true as const } : {}
		if (same !== undefined) found.push({ term: { node, ...placed }, fits: allOf([given(node, from), same]), ...(item ? { item } : {}) })
		if (type.type !== 'integer' || kindKey(type) !== kindKey(from)) return
		for (const op of ['add', 'sub']) {
			const moved = { op, args: [node, literalOf(type, '1')] }
			found.push({ term: { node: moved, ...placed }, fits: allOf([given(node, from), within(type, moved)]), ...(item ? { item } : {}) })
		}
	}
	// 「有一筆的欄位等於挑的值，而且…」：挑那一筆的欄位就好，不必再找一次。
	for (const condition of required) {
		if (condition.op !== 'exists' || typeof condition.list !== 'string') continue
		const list = world.noun(condition.list)?.type
		for (const node of equalTo(world, noun, nouns, conjuncts(world, condition.holds))) {
			const field = list?.type === 'list' && isRecord(node) && isFieldForm(node) && node.follow === undefined && (node.of === undefined || node.of === condition.as) ? list.fields.find(item => item.id === node.field) : undefined
			if (field) near({ field: field.id, of: as }, valueTypeOf(world, field.type), { list: condition.list, as, opened: condition })
		}
	}
	for (const id of read) {
		const other = world.noun(id)?.type
		if (!other || nouns.includes(id)) continue
		if (other.type !== 'list') near({ noun: id }, other)
		else for (const field of other.fields) near({ field: field.id, of: as }, valueTypeOf(world, field.type), { list: id, as })
	}
	const { min, max } = type as Readonly<{ min?: string; max?: string }>
	const constants: readonly (string | boolean)[] = type.type === 'boolean' ? [true, false] : type.type === 'enum' ? type.values.map(item => item.id) : ORDERED.has(type.type) ? [...min === undefined ? [] : [min], ...max === undefined ? [] : [max]] : []
	for (const value of constants) found.push({ term: { node: literalOf(type, value) }, fits: TRUE })
	if (type.optional) found.push({ term: { absent: true }, fits: TRUE })
	return found
}

/** 整個是一個名詞或公式時，它宣告的型別。 */
function declaredType(world: ExpressionWorld, node: unknown): StoredNounType | undefined {
	if (!isRecord(node) || Object.keys(node).length !== 1) return undefined
	if (typeof node.noun === 'string') return world.noun(node.noun)?.type
	const formula = typeof node.formula === 'string' ? world.definition(node.formula)?.element.formula : undefined
	return formula && formulaValueType(world, formula)
}

/** ref 欄位的值是對方的識別值。 */
function valueTypeOf(world: ExpressionWorld, type: StoredFieldType): StoredFieldType {
	if (type.type !== 'ref') return type
	const list = world.noun(type.list)?.type
	const identity = list?.type === 'list' ? list.fields.find(field => field.id === list.identity)?.type : undefined
	return identity ? { ...identity, ...(type.optional ? { optional: true as const } : {}) } as StoredFieldType : type
}

/** 這些名詞換上這些值時，限制成立的條件；寫不出來時是 undefined。 */
function written(world: ExpressionWorld, held: unknown, places: ReadonlyMap<string, Placed>): unknown {
	const items = [...places.values()].flatMap(place => place.item ?? [])
	try {
		// 包在一筆裡面時，限制裡具名的 Predicate 也要展開。
		const inside = substituted(world, held, new Map([...places].map(([noun, place]) => [noun, place.term])), items.length > 0, new Map(items.flatMap(item => item.opened === undefined ? [] : [[item.opened, item.as]])))
		const fits = [...places.values()].map(place => place.fits)
		return items.reduceRight<unknown>((holds, { list, as }) => ({ op: 'exists', list, as, holds }), allOf([...fits, inside]))
	}
	catch (error) {
		if (error instanceof Unwritable) return undefined
		throw error
	}
}

/** 一起挑的名詞最多試幾種組合。 */
const MAX_CANDIDATES = 40

/** 這幾個名詞一起挑時的候選（不讀它們的條件，成立就挑得到），好用的在前面。 */
export function choiceCandidates(world: ExpressionWorld, nouns: readonly string[], held: unknown, references: readonly ExpressionReference[]): readonly unknown[] {
	const closure = closureOf(world, [], references)
	const read = [...closure.nouns].filter(noun => !closure.typeOnly.has(noun)).sort()
	const places = nouns.map((noun, at) => placesOf(world, noun, nouns, held, read, `pick${at}`))
	let vectors: readonly (readonly number[])[] = [[]]
	for (const list of places) vectors = vectors.flatMap(vector => list.map((_, at) => [...vector, at])).sort((a, b) => a.reduce((sum, item) => sum + item, 0) - b.reduce((sum, item) => sum + item, 0)).slice(0, MAX_CANDIDATES)
	return vectors.flatMap((vector) => {
		const condition = written(world, held, new Map(nouns.map((noun, at) => [noun, places[at]![vector[at]!]!])))
		return condition === undefined || condition === FALSE ? [] : [condition]
	})
}

/** 這幾個名詞換成這些值（純量，照輸入的寫法）時，限制成立的條件；寫不出來時是 undefined。 */
export function choiceOf(world: ExpressionWorld, held: unknown, values: ReadonlyMap<string, unknown>): unknown {
	const places = new Map<string, Placed>()
	for (const [noun, value] of values) {
		const type = world.noun(noun)?.type
		if (!type || (value !== null && ((typeof value !== 'string' && typeof value !== 'boolean') || type.type === 'list' || type.type === 'record' || type.type === 'set'))) return undefined
		const literal = value !== null && type.type === 'enum' ? type.values.find(item => item.value === value)?.id : value
		if (literal === undefined) return undefined
		places.set(noun, { term: literal === null ? { absent: true } : { node: literalOf(type as StoredScalarType, literal as string | boolean) }, fits: TRUE })
	}
	return written(world, held, places)
}

/**
 * 一組輸入上，只要試這些值就知道限制收不收任何一個（單獨一個文字或整數的名詞）：限制只拿它和名詞、欄位、字面值比，所以在這些值之間、之外的值，答案和相鄰的那一個相同。`shown` 是那組輸入（{@link inputsBack} 的寫法）。
 * 和全部都不同的值、比全部都大或都小的值，照 {@link choiceCandidates} 的候選另外看，型別有上下限時也試上下限。看不出來時是 undefined。
 */
export function decisiveValues(world: ExpressionWorld, noun: string, may: unknown, shown: Readonly<Record<string, unknown>>): Readonly<{ values: readonly string[]; beyond: readonly unknown[] }> | undefined {
	const type = world.noun(noun)?.type
	if ((type?.type !== 'text' && type?.type !== 'integer') || (type.type === 'text' ? type.pattern !== undefined || type.maxLength !== undefined : type.unit !== undefined) || type.optional) return undefined
	const against: unknown[] = []
	const limits: readonly Limit[] = type.type === 'text' ? ['other'] : ['high', 'low']
	let beyond: readonly unknown[]
	try {
		beyond = limits.map(limit => substituted(world, may, new Map([[noun, { limit }]]), false, undefined, against))
	}
	catch (error) {
		if (error instanceof Unwritable) return undefined
		throw error
	}
	const literals: string[] = []
	for (const node of against) {
		if (!isRecord(node)) return undefined
		if (isRecord(node.literal)) literals.push(String(node.literal.value))
		else if (typeof node.op === 'string' || (typeof node.noun !== 'string' && !isFieldForm(node))) return undefined
		else if (typeof node.noun === 'string' && definitionGraph(world).computed(node.noun) !== undefined) return undefined
	}
	const seen = new Set<string>(literals)
	const collect = (value: unknown): void => {
		if (typeof value === 'string') seen.add(value)
		else if (Array.isArray(value)) value.forEach(collect)
		else if (isRecord(value)) Object.values(value).forEach(collect)
	}
	collect(shown)
	if (type.type === 'text') return { values: [...seen], beyond }
	const [min, max] = [type.min, type.max].map(bound => bound === undefined ? undefined : BigInt(bound))
	// 有小數的取整數部分，前後各一個也包含它上下的整數。
	const near = [...seen].flatMap(value => /^(-?\d+)(?:\.\d+)?$/u.exec(value)?.[1] ?? []).flatMap(value => [BigInt(value) - 1n, BigInt(value), BigInt(value) + 1n])
	const values = [...new Set([...near, ...[min, max].filter(bound => bound !== undefined)])].filter(value => (min === undefined || value >= min) && (max === undefined || value <= max)).map(String)
	return { values, beyond: beyond.filter((_, at) => (at === 0 ? max : min) === undefined) }
}

/** `condition` 是不是照寫法就看得出 `certain` 成立時一定成立：每一個條件都在裡面，或是它要的那一筆已經有了（清單沒有寫筆數上限時證明做不到）。 */
export function plainlyImplied(world: ExpressionWorld, certain: unknown, condition: unknown): boolean {
	const text = (value: unknown): string => JSON.stringify(value, (_, item: unknown) => isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item)
	/** 代號換成同一種寫法、具名的 Predicate 展開。 */
	const plain = (value: unknown): readonly Readonly<Record<string, unknown>>[] => conjuncts(world, value).flatMap(item => conjuncts(world, substituted(world, item, new Map(), true)))
	const parts = (value: Readonly<Record<string, unknown>>) => new Set(conjuncts(world, value.holds).map(text))
	try {
		const known = plain(certain)
		const texts = new Set(known.map(text))
		return plain(condition).every((wanted) => {
			if (texts.has(text(wanted))) return true
			if (wanted.op !== 'exists') return false
			const needs = parts(wanted)
			return known.some(item => item.op === 'exists' && text(item.list) === text(wanted.list) && [...needs].every(need => parts(item).has(need)))
		})
	}
	catch (error) {
		if (error instanceof Unwritable) return false
		throw error
	}
}

// ---- 釘住一組輸入 ----

/**
 * 一組輸入（{@link inputsBack} 的寫法）寫成的條件：每個名詞是這個值，清單是這幾筆。寫不出來的（集合、裡面的清單、決策表的輸出和狀態）不寫，條件就鬆一點；在鬆的條件下挑不到，這一組也挑不到。
 */
export function pinned(world: ExpressionWorld, inputs: Readonly<Record<string, unknown>>): unknown {
	const same = (type: StoredFieldType | StoredNounType, node: Readonly<Record<string, unknown>>, value: unknown): unknown => {
		if (value === undefined || value === null) return type.optional ? notOf(isPresent(node)) : TRUE
		const read = valueTypeOf(world, type as StoredFieldType)
		if (read.type === 'record') return isRecord(value) ? allOf(read.fields.map(field => same(field.type, { ...node, follow: [...Array.isArray(node.follow) ? node.follow as readonly unknown[] : [], field.id] }, value[field.key]))) : TRUE
		if (read.type === 'list' || read.type === 'set' || read.type === 'ref' || (typeof value !== 'string' && typeof value !== 'boolean')) return TRUE
		const literal = read.type === 'enum' ? read.values.find(item => item.value === value)?.id : value
		return literal === undefined ? TRUE : allOf([type.optional ? isPresent(node) : TRUE, { op: 'eq', args: [node, literalOf(read, literal)] }])
	}
	const items = (noun: string, type: StoredListType, value: readonly unknown[]): unknown => {
		const rows = value.map(item => allOf(type.fields.map(field => same(field.type, { field: field.id }, isRecord(item) ? item[field.key] : undefined))))
		return allOf([
			{ op: 'eq', args: [{ op: 'count', list: noun }, { literal: { type: 'integer', value: String(value.length) } }] },
			...(rows.length === 0 ? [] : [{ op: 'forall', list: noun, holds: anyOf(rows) }]),
			...rows.map(holds => ({ op: 'exists', list: noun, holds })),
		])
	}
	return allOf(Object.keys(inputs).sort().map((noun) => {
		const type = world.noun(noun)?.type
		if (!type) return TRUE
		const value = inputs[noun]
		if (type.type !== 'list') return same(type, { noun }, value)
		return Array.isArray(value) ? allOf([type.optional ? isPresent({ noun }) : TRUE, items(noun, type, value)]) : type.optional ? notOf(isPresent({ noun })) : TRUE
	}))
}
