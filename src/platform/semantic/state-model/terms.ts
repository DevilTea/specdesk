import { isRecord } from '../../../domain/validation'
import { definitionGraph } from '../definition-graph'
import type { ExpressionWorld } from '../expression-world'
import { readsList, type StoredFieldType, type StoredNounType } from '../noun-type'

/**
 * 運算式裡的一個值從哪裡來（17 §1.1「怎麼算同一組」、§5.3〔共識：D556、D559〕），和逐一看過運算式裡每一個節點的走法。只看寫法，不求值。
 */

/** 放值的地方：一個名詞，或它的一個欄位（清單的是每一筆的那個欄位，`record` 裡面的一層一層寫）。 */
export type Place = Readonly<{ noun: string; fields: readonly string[]; type: StoredFieldType | StoredNounType | undefined }>

export const placeKey = (place: Place): string => [place.noun, ...place.fields].join('/')

/** 讀欄位的一步。整筆存進另一種型別時欄位的 ID 不同，用 `key` 對（17 §1.1「同名的欄位各自連」）。 */
export type Step = Readonly<{ id: string; key: string | undefined }>
const stepOf = (world: ExpressionWorld, id: string): Step => ({ id, key: world.fieldOf(id)?.key })
export const stepsOf = (world: ExpressionWorld, value: unknown): readonly Step[] => (Array.isArray(value) ? value : []).filter(step => typeof step === 'string').map(step => stepOf(world, step))

export const nounPlace = (world: ExpressionWorld, noun: string): Place => ({ noun, fields: [], type: world.noun(noun)?.type })

/** 往裡面走一步：清單、`record` 是它的欄位，`ref` 是換到它指的那份清單的一筆。走不下去時是 undefined。 */
export function placeField(world: ExpressionWorld, place: Place, step: Step): Place | undefined {
	const { type } = place
	if (type?.type === 'ref') return placeField(world, nounPlace(world, type.list), step)
	if (type?.type !== 'list' && type?.type !== 'record') return undefined
	const field = type.fields.find(item => item.id === step.id) ?? type.fields.find(item => step.key !== undefined && item.key === step.key)
	return field && { noun: place.noun, fields: [...place.fields, field.id], type: field.type }
}

/** 遇到不是原封不動搬過來的部分：算出來或寫死的運算式（和它讀得到的那一筆），或決定用哪一支的條件（`condition`）。 */
export type Computed = (value: unknown, items: Item | undefined, condition?: true) => void

/** 逐筆求值時讀得到的一筆：`read` 給這一筆的一個欄位（走幾步）是哪些地方的值。 */
export type Item = Readonly<{ as: unknown; read: (steps: readonly Step[], computed?: Computed) => readonly Place[]; outer: Item | undefined }>

/** 名詞的一筆（`effect` 的 `map`、`edit` 讀的那一筆）。 */
export const itemOf = (world: ExpressionWorld, list: string, as: unknown): Item => ({ as, read: steps => walk(world, nounPlace(world, list), steps), outer: undefined })

function walk(world: ExpressionWorld, start: Place, steps: readonly Step[]): readonly Place[] {
	let place: Place | undefined = start
	for (const step of steps) if (place) place = placeField(world, place, step)
	return place ? [place] : []
}

function itemFor(items: Item | undefined, of: unknown): Item | undefined {
	let found = items
	while (found && of !== undefined && found.as !== of) found = found.outer
	return found
}

/** 進到逐筆的運算的一筆裡面。 */
export function enter(world: ExpressionWorld, operator: Readonly<Record<string, unknown>>, items: Item | undefined, seen: readonly string[] = []): Item {
	return { as: operator.as, read: (steps, computed) => listed(world, operator.list, items, steps, seen, computed), outer: items }
}

/** 一份清單（逐筆的運算的 `list`）每一筆的一個欄位。 */
function listed(world: ExpressionWorld, list: unknown, items: Item | undefined, steps: readonly Step[], seen: readonly string[], computed?: Computed): readonly Place[] {
	return typeof list === 'string' ? origins(world, { noun: list }, undefined, steps, seen, computed) : origins(world, list, items, steps, seen, computed)
}

/**
 * 這個運算式算出來的值，原封不動來自哪些地方：直接讀的、經過公式、`definedBy`、`if` 的任何一支得到的（17 §1.1）。算出來的（加減、`count`、比較）和寫死的不是。
 * `coalesce`、`min`、`max`、排序取第一筆，也是把其中一個的值原封不動給出來，一樣算；集合的運算把裡面的值照抄過去，也算。`steps` 是再往結果裡面走的欄位。
 * `onComputed` 給要知道「讀到什麼」的用：其他算出來的部分，和 `if` 的條件。同一條公式只走一次，同一個 `onComputed` 也只叫一次。
 */
export function origins(world: ExpressionWorld, value: unknown, items: Item | undefined = undefined, steps: readonly Step[] = [], seen: readonly string[] = [], onComputed?: Computed): readonly Place[] {
	if (!isRecord(value)) return []
	const into = [...stepsOf(world, value.follow), ...steps]
	const formula = (id: string): readonly Place[] => formulaOrigins(world, id, into, seen, onComputed)
	if (typeof value.noun === 'string') {
		const computed = definitionGraph(world).computed(value.noun)
		if (computed?.kind === 'formula') return formula(computed.target)
		if (computed) {
			onComputed?.({ [computed.kind]: computed.target }, undefined)
			return []
		}
		return walk(world, nounPlace(world, value.noun), into)
	}
	if (typeof value.formula === 'string') return formula(value.formula)
	if (typeof value.field === 'string') return itemFor(items, value.of)?.read([stepOf(world, value.field), ...into], onComputed) ?? []
	if (isRecord(value.record)) {
		const [first, ...rest] = into
		if (!first) {
			for (const field of Object.values(value.record)) onComputed?.(field, items)
			return []
		}
		const field = Object.keys(value.record).find(id => id === first.id) ?? Object.keys(value.record).find(id => first.key !== undefined && world.fieldOf(id)?.key === first.key)
		return field === undefined ? [] : origins(world, value.record[field], items, rest, seen, onComputed)
	}
	switch (value.op) {
		case 'if':
			onComputed?.(value.condition, items, true)
			return [value.then, value.else].flatMap(branch => origins(world, branch, items, into, seen, onComputed))
		case 'coalesce':
		case 'min':
		case 'max':
		case 'concat':
		case 'union':
		case 'intersect':
		case 'difference': return (Array.isArray(value.args) ? value.args : []).flatMap(item => origins(world, item, items, into, seen, onComputed))
		case 'unionOver':
		case 'intersectOver': return origins(world, value.of, enter(world, value, items, seen), into, seen, onComputed)
		case 'collect': return value.of === undefined ? listed(world, value.list, items, into, seen, onComputed) : origins(world, value.of, enter(world, value, items, seen), into, seen, onComputed)
		default:
			onComputed?.(value, items)
			return []
	}
}

/** 走過的公式。`cut` 是碰到引用繞圈（B 級）的次數：繞圈時的答案和從哪裡走進來有關，不能記。 */
type Walked = { readonly places: Map<string, readonly Place[]>; cut: number }
const walked = new WeakMap<ExpressionWorld | Computed, Walked>()

/** 公式讀不到外面那一筆，所以答案只看往結果裡面走哪幾步；一條公式讀前一條兩次、一層接一層時，不記著會每一層多一倍。 */
function formulaOrigins(world: ExpressionWorld, id: string, steps: readonly Step[], seen: readonly string[], onComputed: Computed | undefined): readonly Place[] {
	const owner = onComputed ?? world
	let known = walked.get(owner)
	if (!known) walked.set(owner, known = { places: new Map(), cut: 0 })
	if (seen.includes(id)) {
		known.cut++
		return []
	}
	const key = JSON.stringify([id, ...steps.map(step => [step.id, step.key])])
	const before = known.cut
	const found = known.places.get(key)
	if (found) return found
	const places = [...new Map(origins(world, world.definition(id)?.element.formula?.expression, undefined, steps, [...seen, id], onComputed).map(place => [placeKey(place), place])).values()]
	if (known.cut === before) known.places.set(key, places)
	return places
}

/** 一個型別裡每一個不再有欄位的地方；清單的走進每一筆，純量的是空的路徑。 */
export function leaves(type: StoredFieldType | StoredNounType | undefined): readonly (readonly Step[])[] {
	if (type?.type !== 'list' && type?.type !== 'record') return [[]]
	return type.fields.flatMap(field => leaves(field.type).map(rest => [{ id: field.id, key: field.key }, ...rest]))
}

/** 一個節點裡面的運算式，和讀得到的那一筆。 */
type Inside = readonly [value: unknown, items: Item | undefined]

function inside(world: ExpressionWorld, node: Readonly<Record<string, unknown>>, items: Item | undefined): readonly Inside[] {
	if (Object.hasOwn(node, 'literal') || Object.hasOwn(node, 'state')) return []
	if (isRecord(node.happens)) return Object.values(isRecord(node.happens.with) ? node.happens.with : {}).map(value => [value, items])
	if (isRecord(node.record)) return Object.values(node.record).map(value => [value, items])
	const item = readsList(node) ? enter(world, node, items) : items
	// 逐筆的運算只有 `list` 和 `limit` 在清單外面求。
	return Object.entries(node).map(([key, value]) => [value, key === 'list' || key === 'limit' ? items : item])
}

/** 看過運算式裡的每一個節點（`{ … }`），包括 `where`、條件和裡面的運算式；引用的公式、Predicate 不走進去。 */
export function visit(world: ExpressionWorld, value: unknown, items: Item | undefined, seen: (node: Readonly<Record<string, unknown>>, items: Item | undefined) => void): void {
	if (Array.isArray(value)) value.forEach(item => visit(world, item, items, seen))
	if (!isRecord(value)) return
	// 排序的一層 `{ by, direction }` 不是運算式。
	if (!Object.hasOwn(value, 'by')) seen(value, items)
	for (const [part, reads] of inside(world, value, items)) visit(world, part, reads, seen)
}
