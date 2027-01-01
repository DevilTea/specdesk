import { isRecord } from '../../../domain/validation'
import { definitionGraph } from '../definition-graph'
import type { ExpressionWorld } from '../expression-world'
import { listChange } from '../list-map'
import { mayLack, refReferences, type StoredField, type StoredFieldType, type StoredListType, type StoredNounType } from '../noun-type'
import type { EffectPart, OutcomePart } from './parts'
import { ownerOf } from './subjects'
import { nounPlace, placeField, type Place } from './terms'

/**
 * 做完這個結果之後，這個名詞**一定**合型別（17 §6 第 5 點、§1.5〔共識：D570 (1)〕）。`effect` 讀到的每一個值都當成它的型別裡的任何一個，不管操作的條件有沒有先擋掉。
 *
 * 只看寫法，回答「一定合」或「看不出來」。看不出來時多放一個名詞、多算一步「不知道會變成什麼」，只會多說沒有查完；說錯「一定合」才會說錯結論，所以不認得的寫法一律是看不出來。
 *
 * 整數算出範圍（`if` 的條件會縮小它），其他有限制的型別只認得原封不動搬過來、寫死的值，和 enum 的值。沒有限制的型別什麼值都合，只要一定有值。算不出值的組合（沒給的值拿去算、除以零）不算不合型別。
 */
export function alwaysFits(world: ExpressionWorld, part: OutcomePart, noun: string): boolean {
	let known = answers.get(part)
	if (!known) answers.set(part, known = new Map())
	let answer = known.get(noun)
	if (answer === undefined) {
		try { answer = judge(world, part, noun) }
		catch (error) {
			if (!(error instanceof TooManySteps)) throw error
			answer = false
		}
		known.set(noun, answer)
	}
	return answer
}

const answers = new WeakMap<OutcomePart, Map<string, boolean>>()

/**
 * 一題最多算幾步。公式一個讀一個、每一個的條件又都縮小最裡面讀到的名詞時，要分開算的情況是公式個數的 2 的次方；超過時是看不出來。
 * 一題的步數只由寫法決定：算過的公式只在同一題裡共用，不然先問過哪幾題會改變答案。
 */
const MAX_STEPS = 20_000
class TooManySteps extends Error {}

function judge(world: ExpressionWorld, part: OutcomePart, noun: string): boolean {
	const scope = newScope()
	const target = world.noun(noun)?.type
	const effects = part.changes.get(noun) ?? []
	if (effects.length === 0) return true
	if (!target) return false
	if (borrowedRefs(world, noun, effects).size > 0) return false
	if (target.type !== 'list') return effects.every(({ entry }) => fits(world, target, evaluate(world, entry, scope)))
	return listFits(world, noun, target, part, effects.map(effect => effect.entry), scope)
}

/**
 * 這個名詞指到的清單裡，屬於某一種主體、`effect` 又從別處讀到指到它的 `ref` 的那幾份（17 §1.5〔共識：D575 (1)〕）：參數、整個系統的或別種主體的名詞存的 `ref`，看不出指的是哪一份。
 *
 * 只看 `effect` 有沒有讀到，不看讀到的有沒有存進去：只拿來比的也算，只會多說看不出來。這個名詞自己原本存的不算。
 */
export function borrowedRefs(world: ExpressionWorld, noun: string, effects: readonly EffectPart[]): ReadonlySet<string> {
	const pointsTo = (id: string, list: string) => refReferences(world.noun(id)?.type).some(({ target }) => target === list)
	return new Set(refReferences(world.noun(noun)?.type).flatMap(({ target }) => {
		const list = ownerOf(world, target)
		if (list.kind !== 'subject') return []
		const elsewhere = (id: string) => {
			const owner = ownerOf(world, id)
			return id !== noun && definitionGraph(world).computed(id) === undefined && !(owner.kind === 'subject' && owner.subject === list.subject)
		}
		return effects.some(({ reads }) => [...reads.given].some(id => pointsTo(id, target)) || [...reads.nouns].some(id => pointsTo(id, target) && elsewhere(id))) ? [target] : []
	}))
}

/** 清單的欄位各自合型別之外，識別值不能重複，也不能超過筆數。 */
function listFits(world: ExpressionWorld, noun: string, type: StoredListType, part: OutcomePart, entries: readonly unknown[], outside: Scope): boolean {
	const changes = entries.map(listChange)
	const fresh = new Set((part.outcome.choices ?? []).filter(choice => choice.fresh).map(choice => choice.noun))
	const added: string[] = []
	for (const change of changes) {
		// 整份換掉的（公式）看不出有幾筆、有沒有重複。
		if (!change) return false
		const { set } = change.change ?? { set: {} }
		if (type.identity !== undefined && Object.hasOwn(set, type.identity)) return false
		const scope: Scope = { ...outside, item: nounPlace(world, noun) }
		if (!Object.entries(set).every(([id, value]) => fieldFits(world, type.fields, id, change.change?.where === undefined ? evaluate(world, value, scope) : evaluate(world, value, narrowed(world, change.change.where, true, scope))))) return false
		// 別的欄位的 `onlyIf` 看著改到的欄位時，那個欄位該不該有值跟著變。
		if (type.fields.some(field => Object.keys(field.type.onlyIf ?? {}).some(id => Object.hasOwn(set, id)))) return false
		for (const item of change.add) {
			if (!isRecord(item) || !isRecord(item.record) || type.maxItems !== undefined) return false
			const { record } = item
			if (!type.fields.every(field => fieldFits(world, type.fields, field.id, Object.hasOwn(record, field.id) ? evaluate(world, record[field.id], outside) : ABSENT))) return false
			if (type.identity === undefined) continue
			const identity = record[type.identity]
			// 只認得直接寫 `fresh` 挑的那一個，而且一個只能用一次。
			if (!isRecord(identity) || typeof identity.noun !== 'string' || !fresh.has(identity.noun) || added.includes(identity.noun)) return false
			added.push(identity.noun)
		}
	}
	return true
}

/** `onlyIf` 的欄位該不該有值要看另一個欄位，這裡看不出來。 */
const fieldFits = (world: ExpressionWorld, fields: readonly StoredField[], id: string, value: Value): boolean => {
	const type = fields.find(field => field.id === id)?.type
	return type !== undefined && type.onlyIf === undefined && fits(world, type, value)
}

/** 一個值可能是什麼：`absent` 是可能沒有值；`any` 是有值時的每一種可能，空的是一定沒有值。 */
type Value = Readonly<{ absent: boolean; any: readonly Present[] }>
type Present =
	/** 這個範圍裡的整數，沒有寫的那一邊沒有界限。 */
	| Readonly<{ kind: 'integer'; min?: bigint | undefined; max?: bigint | undefined }>
	/** 這個型別裡的任何一個值。 */
	| Readonly<{ kind: 'type'; type: StoredFieldType | StoredNounType }>
	| Readonly<{ kind: 'literal'; value: unknown }>
	| Readonly<{ kind: 'record'; fields: Readonly<Record<string, Value>> }>
	/** 看不出來。 */
	| Readonly<{ kind: 'other' }>

const ABSENT: Value = { absent: true, any: [] }
const OTHER: Value = { absent: true, any: [{ kind: 'other' }] }
const SOMETHING: Value = { absent: false, any: [{ kind: 'other' }] }

/** 一題裡算過的公式，照條件縮小成什麼樣子分開記，和走了幾步。繞圈（B 級）的不記，答案和從哪裡走進來有關。 */
type Work = { readonly values: Map<string, Value>; cut: number; steps: number }
/** `item` 是正在改的那一筆；`known` 是 `if` 的條件已經縮小過的讀法（寫成 JSON）。`seen` 是走過的公式。 */
type Scope = Readonly<{ item?: Place | undefined; known: ReadonlyMap<string, Value>; seen: readonly string[]; work: Work }>
const newScope = (): Scope => ({ known: new Map(), seen: [], work: { values: new Map(), cut: 0, steps: 0 } })
const step = ({ work }: Scope): void => {
	if (++work.steps > MAX_STEPS) throw new TooManySteps()
}

/** 有值就一定合的型別。 */
function unrestricted(type: StoredFieldType | StoredNounType): boolean {
	switch (type.type) {
		case 'boolean': return true
		case 'integer':
		case 'instant': return type.min === undefined && type.max === undefined
		case 'text': return type.maxLength === undefined && type.pattern === undefined
		default: return false
	}
}

function fits(world: ExpressionWorld, type: StoredFieldType | StoredNounType, { absent, any }: Value): boolean {
	if (absent && !mayLack(type)) return false
	return any.every(value => unrestricted(type) || presentFits(world, type, value))
}

function presentFits(world: ExpressionWorld, type: StoredFieldType | StoredNounType, value: Present): boolean {
	switch (value.kind) {
		case 'integer': return type.type === 'integer' && (type.min === undefined || (value.min !== undefined && value.min >= BigInt(type.min))) && (type.max === undefined || (value.max !== undefined && value.max <= BigInt(type.max)))
		// 型別要完全相同（有沒有可以不給，前面已經看過）。`ref` 指的那一筆會不會不見，看的是移除它的操作（§6 第 6 點）。
		case 'type': return shape(value.type) === shape(type) || (type.type === 'enum' && value.type.type === 'enum' && value.type.values.every(item => type.values.some(own => own.id === item.id)))
		case 'literal': return type.type === 'enum' && type.values.some(item => item.id === value.value)
		case 'record': return type.type === 'record' && type.fields.every(field => fieldFits(world, type.fields, field.id, value.fields[field.id] ?? ABSENT))
		case 'other': return false
	}
}

/** 比型別用的寫法：不看標題、可以不給，和元素的 `key`。 */
function shape(type: StoredFieldType | StoredNounType): string {
	return JSON.stringify({ ...type, optional: undefined, onlyIf: undefined }, (name, value: unknown) => name === 'title' ? undefined : isRecord(value) ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1)) : value)
}

/** 一個型別裡的任何一個值。 */
const anyOf = (type: StoredFieldType | StoredNounType | undefined): Value => {
	if (!type) return OTHER
	const present: Present = type.type === 'integer' ? { kind: 'integer', min: type.min === undefined ? undefined : BigInt(type.min), max: type.max === undefined ? undefined : BigInt(type.max) } : { kind: 'type', type }
	return { absent: mayLack(type), any: [present] }
}

function evaluate(world: ExpressionWorld, node: unknown, scope: Scope): Value {
	step(scope)
	if (!isRecord(node)) return OTHER
	const known = scope.known.get(JSON.stringify(node))
	if (known) return known
	if (isRecord(node.literal)) return literal(node.literal)
	if (node.absent === true) return ABSENT
	if (typeof node.noun === 'string') {
		const computed = definitionGraph(world).computed(node.noun)
		if (computed) return computed.kind === 'formula' && node.follow === undefined ? formula(world, computed.target, scope) : OTHER
		return along(world, nounPlace(world, node.noun), node.follow)
	}
	if (typeof node.field === 'string') return scope.item ? along(world, scope.item, [node.field, ...(Array.isArray(node.follow) ? node.follow : [])]) : OTHER
	if (typeof node.formula === 'string') return node.follow === undefined ? formula(world, node.formula, scope) : OTHER
	if (isRecord(node.record)) return { absent: false, any: [{ kind: 'record', fields: Object.fromEntries(Object.entries(node.record).map(([id, value]) => [id, evaluate(world, value, scope)])) }] }
	const args = Array.isArray(node.args) ? node.args : []
	const all = () => args.map(value => evaluate(world, value, scope))
	switch (node.op) {
		case 'if': return either([evaluate(world, node.then, narrowed(world, node.condition, true, scope)), evaluate(world, node.else, narrowed(world, node.condition, false, scope))])
		case 'coalesce': {
			const values = all()
			return { absent: values.every(value => value.absent), any: merged(values.flatMap(value => value.any)) }
		}
		case 'add': return arithmetic(all(), (left, right) => ({ min: plus(left.min, right.min), max: plus(left.max, right.max) }))
		case 'sub': return arithmetic(all(), (left, right) => ({ min: plus(left.min, negative(right.max)), max: plus(left.max, negative(right.min)) }))
		case 'min': return arithmetic(all(), (left, right) => ({ min: least(left.min, right.min), max: left.max === undefined ? right.max : right.max === undefined ? left.max : least(left.max, right.max) }))
		case 'max': return arithmetic(all(), (left, right) => ({ min: left.min === undefined ? right.min : right.min === undefined ? left.min : greatest(left.min, right.min), max: greatest(left.max, right.max) }))
		case 'count': return { absent: false, any: [{ kind: 'integer', min: 0n }] }
		// 取第一筆可能一筆都沒有；其他的運算和判斷，算得出來就有值。
		case 'collect': return OTHER
		default: return typeof node.op === 'string' || typeof node.predicate === 'string' || isRecord(node.state) ? SOMETHING : OTHER
	}
}

const plus = (left: bigint | undefined, right: bigint | undefined): bigint | undefined => left === undefined || right === undefined ? undefined : left + right
const negative = (value: bigint | undefined): bigint | undefined => value === undefined ? undefined : -value
const least = (left: bigint | undefined, right: bigint | undefined): bigint | undefined => left === undefined || right === undefined ? undefined : left < right ? left : right
const greatest = (left: bigint | undefined, right: bigint | undefined): bigint | undefined => left === undefined || right === undefined ? undefined : left > right ? left : right

type Bounds = Readonly<{ min: bigint | undefined; max: bigint | undefined }>

/** 每一個都是整數時算出範圍；沒有給的值拿去算是算不出值，不算不合型別。 */
function arithmetic(values: readonly Value[], combine: (left: Bounds, right: Bounds) => Bounds): Value {
	const ranges = values.map(value => hull(value))
	const [first, ...rest] = ranges
	if (!first || !rest.every(range => range !== undefined)) return SOMETHING
	return { absent: false, any: [{ kind: 'integer', ...rest.reduce<Bounds>((left, right) => combine(left, right!), first) }] }
}

function hull({ any }: Value): Bounds | undefined {
	const ranges = any.flatMap(value => value.kind === 'integer' ? [value] : [])
	if (ranges.length === 0 || ranges.length < any.length) return undefined
	return { min: ranges.map(range => range.min).reduce(least), max: ranges.map(range => range.max).reduce(greatest) }
}

const either = (values: readonly Value[]): Value => ({ absent: values.some(value => value.absent), any: merged(values.flatMap(value => value.any)) })

/**
 * 重複的可能併成一個，不然一串公式各讀前一個兩次時，個數每一層多一倍。合不合型別和範圍都和沒有併的時候一樣：整數只看最小和最大的，`record` 一格一格看。
 */
function merged(values: readonly Present[]): readonly Present[] {
	if (values.length < 2) return values
	const found = new Map<string, Present>()
	for (const value of values) {
		const key = value.kind === 'type' ? `type ${shape(value.type)}` : value.kind === 'literal' ? `literal ${JSON.stringify(value.value)}` : value.kind
		const same = found.get(key)
		found.set(key, same === undefined ? value : both(same, value))
	}
	return [...found.values()]
}

function both(left: Present, right: Present): Present {
	if (left.kind === 'integer' && right.kind === 'integer') return { kind: 'integer', min: least(left.min, right.min), max: greatest(left.max, right.max) }
	if (left.kind !== 'record' || right.kind !== 'record') return left
	return { kind: 'record', fields: Object.fromEntries([...new Set([...Object.keys(left.fields), ...Object.keys(right.fields)])].map(id => [id, either([left.fields[id] ?? ABSENT, right.fields[id] ?? ABSENT])])) }
}

function literal(value: Readonly<Record<string, unknown>>): Value {
	if (value.type === 'integer' && typeof value.value === 'string' && /^-?\d+$/.test(value.value)) return { absent: false, any: [{ kind: 'integer', min: BigInt(value.value), max: BigInt(value.value) }] }
	return { absent: false, any: [{ kind: 'literal', value: value.value }] }
}

/** 一個公式（連同它讀到的公式和 Predicate）裡寫到的讀法，寫成 `known` 的鍵。 */
const readings = new WeakMap<ExpressionWorld, Map<string, ReadonlySet<string>>>()
function readingsOf(world: ExpressionWorld, id: string): ReadonlySet<string> {
	let cache = readings.get(world)
	if (!cache) readings.set(world, cache = new Map())
	const known = cache.get(id)
	if (known) return known
	const found = new Set<string>()
	const visited = new Set<string>()
	const follow = (target: unknown): void => {
		if (typeof target !== 'string' || visited.has(target)) return
		visited.add(target)
		const element = world.definition(target)?.element
		visit(element?.formula?.expression)
		visit(element?.predicate?.predicate)
	}
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) return node.forEach(visit)
		if (!isRecord(node)) return
		if (typeof node.noun === 'string' || typeof node.field === 'string') found.add(JSON.stringify(node))
		if (typeof node.noun === 'string') follow(definitionGraph(world).computed(node.noun)?.target)
		follow(node.formula)
		follow(node.predicate)
		Object.values(node).forEach(visit)
	}
	follow(id)
	cache.set(id, found)
	return found
}

function formula(world: ExpressionWorld, id: string, scope: Scope): Value {
	const definition = world.definition(id)
	if (!definition?.element.formula) return OTHER
	const { work } = scope
	if (scope.seen.includes(id)) {
		work.cut++
		return OTHER
	}
	// 條件縮小了公式讀不到的名詞時，算出來的一樣，不用分開算。
	const readable = readingsOf(world, id)
	const known = new Map([...scope.known].filter(([node]) => readable.has(node)).sort(([left], [right]) => left < right ? -1 : 1))
	const key = `${id} ${JSON.stringify([...known], (_, value: unknown) => typeof value === 'bigint' ? `${value}n` : value)}`
	const found = work.values.get(key)
	if (found) return found
	const before = work.cut
	// 公式讀到的名詞和外面的是同一個值，條件縮小過的照樣算；讀不到外面那一筆。
	const value = evaluate(world, definition.element.formula.expression, { ...scope, known, item: undefined, seen: [...scope.seen, id] })
	if (work.cut === before) work.values.set(key, value)
	return value
}

function along(world: ExpressionWorld, start: Place, follow: unknown): Value {
	let place: Place | undefined = start
	let absent = false
	for (const step of Array.isArray(follow) ? follow : []) {
		if (typeof step !== 'string' || !place) return OTHER
		// 沿 `ref` 或 `record` 往裡面讀，前面的沒有值時整個就沒有值。
		absent ||= place.type?.type !== 'list' && mayLack(place.type)
		place = placeField(world, place, { id: step, key: undefined })
	}
	const value = anyOf(place?.type)
	return { ...value, absent: value.absent || absent }
}

/** 條件成立（或不成立）時，直接讀到的整數的範圍，和一定有值的讀法。看不懂的條件不縮小。 */
function narrowed(world: ExpressionWorld, condition: unknown, holds: boolean, scope: Scope): Scope {
	step(scope)
	if (!isRecord(condition)) return scope
	const args = Array.isArray(condition.args) ? condition.args : []
	if (typeof condition.predicate === 'string') {
		const definition = world.definition(condition.predicate)
		return scope.seen.includes(condition.predicate) || !definition?.element.predicate ? scope : { ...narrowed(world, definition.element.predicate.predicate, holds, { ...scope, item: undefined, seen: [...scope.seen, condition.predicate] }), item: scope.item, seen: scope.seen }
	}
	if (condition.op === 'not') return narrowed(world, args[0], !holds, scope)
	// 全部成立時每一個都成立；全部不成立時每一個都不成立。其他時候不知道是哪一個。
	if (condition.op === (holds ? 'all' : 'any')) return args.reduce<Scope>((before, item) => narrowed(world, item, holds, before), scope)
	if (condition.op === 'isPresent' && holds) return refine(world, args[0], scope, value => ({ ...value, absent: false }))
	const comparison = COMPARISONS[String(condition.op)]
	const [left, right] = args
	if (!comparison || args.length !== 2) return scope
	const relation = holds ? comparison : OPPOSITE[comparison]
	const first = hull(evaluate(world, left, scope))
	const second = hull(evaluate(world, right, scope))
	// 比大小算得出來，兩邊就都有值。比相等的可能是整筆 `record`，一邊沒有值時怎麼算不在這裡猜，照舊可能沒有。
	const ordered = relation !== 'eq' && relation !== 'neq'
	const cut = (bounds: Bounds | undefined, limit: (range: Bounds, by: Bounds) => Bounds) => (value: Value): Value => {
		const own = hull(value)
		return { absent: value.absent && !ordered, any: own && bounds ? [{ kind: 'integer', ...limit(own, bounds) }] : value.any }
	}
	const once = refine(world, left, scope, cut(second, (range, by) => limited(range, relation, by)))
	return refine(world, right, once, cut(first, (range, by) => limited(range, MIRROR[relation], by)))
}

type Relation = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte'
const COMPARISONS: Readonly<Record<string, Relation | undefined>> = { eq: 'eq', neq: 'neq', lt: 'lt', lte: 'lte', gt: 'gt', gte: 'gte' }
const OPPOSITE: Readonly<Record<Relation, Relation>> = { eq: 'neq', neq: 'eq', lt: 'gte', lte: 'gt', gt: 'lte', gte: 'lt' }
const MIRROR: Readonly<Record<Relation, Relation>> = { eq: 'eq', neq: 'neq', lt: 'gt', lte: 'gte', gt: 'lt', gte: 'lte' }

function limited(range: Bounds, relation: Relation, by: Bounds): Bounds {
	const above = (limit: bigint | undefined): bigint | undefined => limit === undefined ? range.min : range.min === undefined ? limit : greatest(range.min, limit)
	const below = (limit: bigint | undefined): bigint | undefined => limit === undefined ? range.max : range.max === undefined ? limit : least(range.max, limit)
	switch (relation) {
		case 'eq': return { min: above(by.min), max: below(by.max) }
		case 'neq': return range
		case 'lt': return { min: range.min, max: below(plus(by.max, -1n)) }
		case 'lte': return { min: range.min, max: below(by.max) }
		case 'gt': return { min: above(plus(by.min, 1n)), max: range.max }
		case 'gte': return { min: above(by.min), max: range.max }
	}
}

/** 只縮小直接讀到的：名詞或這一筆的欄位。算出來的不記，同樣的式子再寫一次會重新算。 */
function refine(world: ExpressionWorld, node: unknown, scope: Scope, change: (value: Value) => Value): Scope {
	if (!isRecord(node) || (typeof node.noun !== 'string' && typeof node.field !== 'string')) return scope
	return { ...scope, known: new Map(scope.known).set(JSON.stringify(node), change(evaluate(world, node, scope))) }
}
