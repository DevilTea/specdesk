import { isRecord } from '../../domain/validation'
import { isListChange, isListMap, type StoredListEdit, type StoredListMap } from './expression-format'
import { holdsInnerList, isFieldForm, isPositionForm, readsList, type StoredFieldType, type StoredListType } from './noun-type'
import { allOf, anyOf, notOf, TRUE } from './stored-conditions'

/**
 * `effect` 的 `map`、`edit`（補格式組 3b）改的一筆（D463）放進平台自己組的條件時怎麼寫，和好幾個 `effect` 改同一份清單時怎麼合成一個（D495 (2)）。
 *
 * 好幾個 `effect` 的改法會合成一份、放進同一個 `forall`，但是每一個的代號（`as`，D487 (2)）是各自取的，合在一起會對不上或撞名。所以先照深度換成固定的代號：改的那一筆是
 * `item0`，裡面第一層逐筆的運算是 `item1`，依此類推。只讀得到一筆的地方不寫代號（讀位置的除外），沒有巢狀的和原本的寫法相同。`edit` 的 `remove` 和 `change` 各取各的代號，讀的都是原來的那一筆，也都換成 `item0`；`add` 沒有那一筆可以讀，照原樣。
 */

const ITEM = 'item'
/** 讀得到的一筆：作者取的代號和深度。 */
type Level = Readonly<{ as: unknown; depth: number; outer?: Level }>

function leveled(value: unknown, at: Level): unknown {
	if (Array.isArray(value)) return value.map(item => leveled(item, at))
	if (!isRecord(value) || isRecord(value.literal)) return value
	const levelOf = (name: unknown): Level | undefined => {
		let read: Level | undefined = at
		while (read && name !== undefined && read.as !== name) read = read.outer
		return read
	}
	// 位置一定要寫是哪一筆，只讀得到一筆的地方也要。
	if (isPositionForm(value)) {
		const read = levelOf(value.position)
		return read ? { position: `${ITEM}${read.depth}` } : value
	}
	if (isFieldForm(value)) {
		const { of, ...rest } = value
		const read = levelOf(of)
		return at.outer && of !== undefined && read ? { ...rest, of: `${ITEM}${read.depth}` } : at.outer || !read ? value : rest
	}
	const each = (item: Readonly<Record<string, unknown>>, level: Level) => Object.fromEntries(Object.entries(item).map(([key, inside]) => [key, leveled(inside, level)]))
	if (isRecord(value.record)) return { ...value, record: each(value.record, at) }
	if (!readsList(value)) return each(value, at)
	const { list, as, ...rest } = value
	const depth = at.depth + 1
	return { ...each(rest, { as, depth, outer: at }), list: leveled(list, at), as: `${ITEM}${depth}` }
}

/** 用代號讀了改的那一筆：逐筆的運算或 `map` 要取代號。 */
const named = (value: unknown): Readonly<{ as?: string }> => ['of', 'position'].some(key => JSON.stringify(value).includes(`"${key}":"${ITEM}0"`)) ? { as: `${ITEM}0` } : {}

const leveledSet = (set: Readonly<Record<string, unknown>>, as: unknown) => Object.fromEntries(Object.entries(set).map(([field, value]) => [field, leveled(value, { as, depth: 0 })]))

/** `map` 改的欄位（欄位 ID → 運算式），代號照深度換好；不是 `map`、或寫法不對（{@link wellFormed}）時是 undefined。 */
export function mapSet(entry: unknown): Readonly<Record<string, unknown>> | undefined {
	return isListMap(entry) && wellFormed(entry) ? leveledSet(entry.set, entry.as) : undefined
}

/** {@link mapSet} 的反向：合好的欄位寫成一個 `map`。 */
export const listMap = (set: Readonly<Record<string, unknown>>): unknown => ({ op: 'map', ...named(set), set })

/** `list` 的每一筆都成立；`holds` 由 {@link mapSet} 的運算式組成。 */
export const everyItem = (list: string, holds: unknown): unknown => ({ op: 'forall', list, ...named(holds), holds })

/** {@link everyItem}、{@link listMap} 裡改的那一筆的代號。 */
export const MAPPED_ITEM = `${ITEM}0`

/**
 * 一個 `effect` 逐筆改一份 list 的內容，代號照深度換好；`map` 是沒有 `where` 的 `change`。先移除、再改、再新增，都讀原來的內容（設計 docs/rfc/research/logic-extension.md §4.2）。
 */
export type ListChange = Readonly<{ remove?: unknown; change?: Readonly<{ where?: unknown; set: Readonly<Record<string, unknown>> }>; add: readonly unknown[] }>

/** 代號的寫法（bedrock 的名稱）。 */
const NAME = /^[a-z][A-Za-z0-9]*$/

/** 裡面每個代號都寫對：讀得到的才能引用，也不和外面的重複。換代號（{@link leveled}）之後就看不出原本寫錯。 */
function namesFit(value: unknown, outer: readonly unknown[]): boolean {
	if (Array.isArray(value)) return value.every(item => namesFit(item, outer))
	if (!isRecord(value) || isRecord(value.literal)) return true
	if (isPositionForm(value)) return outer.includes(value.position)
	if (isFieldForm(value)) return value.of === undefined || outer.includes(value.of)
	if (!readsList(value)) return Object.values(value).every(item => namesFit(item, outer))
	const { list, as, ...rest } = value
	return namesFit(list, outer) && nameFits(as, outer) && namesFit(Object.values(rest), as === undefined ? outer : [...outer, as])
}
const nameFits = (as: unknown, outer: readonly unknown[]): boolean => as === undefined || (typeof as === 'string' && NAME.test(as) && !outer.includes(as))

/** `part` 只有 `keys` 和代號 `as`，代號都寫對。 */
function partFits(part: unknown, keys: readonly string[]): part is Readonly<Record<string, unknown>> {
	if (!isRecord(part) || !nameFits(part.as, []) || !Object.keys(part).every(key => key === 'as' || keys.includes(key))) return false
	return namesFit(keys.map(key => part[key]), part.as === undefined ? [] : [part.as])
}
const setFits = (set: unknown): boolean => isRecord(set) && Object.keys(set).length > 0

/**
 * `map`、`edit` 每一層的形狀對不對（寫入時由 bedrock 檢查，這裡擋的是手改 Git 寫壞的）。合併時只取認得的部分，不對的不能當成沒有寫，否則會對一份沒有人寫過的內容下結論。
 */
function wellFormed(entry: StoredListMap | StoredListEdit): boolean {
	if (isListMap(entry)) return partFits(entry, ['op', 'set']) && setFits(entry.set)
	const { remove, change, add, ...rest } = entry.edit
	return Object.keys(entry).length === 1 && Object.keys(entry.edit).length > 0 && Object.keys(rest).length === 0
		&& (remove === undefined || (partFits(remove, ['where']) && remove.where !== undefined))
		&& (change === undefined || (partFits(change, ['where', 'set']) && setFits(change.set)))
		&& (add === undefined || (Array.isArray(add) && add.length > 0 && add.every(item => isRecord(item) && Object.keys(item).length === 1 && isRecord(item.record) && namesFit(item.record, []))))
}

/** 對這個 list 名詞的改法寫對了：{@link wellFormed}，改的和新增的都是它有的欄位；整份換掉的是一個公式。 */
export function entryFits(type: StoredListType, entry: unknown): boolean {
	const change = listChange(entry)
	if (!change) return wholeFormula(entry) !== undefined
	const known = (fields: unknown): boolean => isRecord(fields) && Object.keys(fields).every(id => type.fields.some(field => field.id === id))
	return known(change.change?.set ?? {}) && change.add.every(item => isRecord(item) && known(item.record))
}

/** `map` 或 `edit` 的內容；整份換掉，或寫法不對時是 undefined。 */
export function listChange(entry: unknown): ListChange | undefined {
	if (!isListChange(entry) || !wellFormed(entry)) return undefined
	if (isListMap(entry)) return { change: { set: leveledSet(entry.set, entry.as) }, add: [] }
	const { remove, change, add } = entry.edit
	const where = (part: Readonly<Record<string, unknown>>) => leveled(part.where, { as: part.as, depth: 0 })
	return {
		...(isRecord(remove) ? { remove: where(remove) } : {}),
		...(isRecord(change) && isRecord(change.set) ? { change: { ...(change.where === undefined ? {} : { where: where(change) }), set: leveledSet(change.set, change.as) } } : {}),
		add: Array.isArray(add) ? add : [],
	}
}

/** 整份換成的公式的 ID（`{ formula }`）；不是這種寫法時是 undefined。 */
export const wholeFormula = (entry: unknown): string | undefined => isRecord(entry) && typeof entry.formula === 'string' && Object.keys(entry).length === 1 ? entry.formula : undefined

/** 對 list 名詞寫了 `map` 以外的改法（`edit` 或整份換掉）：筆數會變，只比欄位的做法不適用。 */
export const resizes = (entry: unknown): boolean => entry !== undefined && !isListMap(entry)

/** 這份 list 收不收移除、新增和整份換掉：每一筆裡面還有清單，或有文字、整數、識別值的集合時，bedrock 只收逐筆改（`map`、只有 `change` 的 `edit`）。 */
export function replaceable(type: StoredListType): boolean {
	const openSet = (inside: StoredFieldType): boolean => inside.type === 'set' ? typeof inside.of !== 'string' : inside.type === 'record' && inside.fields.some(field => openSet(field.type))
	return !holdsInnerList(type) && !type.fields.some(field => openSet(field.type))
}

/** {@link listChange} 的反向。 */
function changeEntry({ remove, change, add }: ListChange): unknown {
	if (remove === undefined && add.length === 0 && change && change.where === undefined) return listMap(change.set)
	return { edit: {
		...(remove === undefined ? {} : { remove: { ...named(remove), where: remove } }),
		...(change === undefined ? {} : { change: { ...named(change), ...change } }),
		...(add.length === 0 ? {} : { add }),
	} }
}

/** 一個欄位改完之後的值（留下來的每一筆都適用）：沒有改到時照原本的。 */
export const changedField = ({ change }: ListChange, field: string): unknown => {
	if (!change || !Object.hasOwn(change.set, field)) return { field }
	return change.where === undefined ? change.set[field] : { op: 'if', condition: change.where, then: change.set[field], else: { field } }
}

/** 一份改法每個改到的欄位的值（留下來的每一筆都適用）；整份換掉、或沒有改到欄位時是 undefined。 */
export function changedFields(entry: unknown): Readonly<Record<string, unknown>> | undefined {
	const mapped = mapSet(entry)
	if (mapped) return mapped
	const change = listChange(entry)
	return change?.change && Object.fromEntries(Object.keys(change.change.set).map(field => [field, changedField(change, field)]))
}

/** 好幾個 `effect` 改同一份 list，合不成一個的原因（B 級，設計 §4.2）：都往有順序的清單新增，或有的整份換掉、有的逐筆改。 */
export type ListClash = 'order' | 'whole'

export function listClash(type: StoredListType, entries: readonly unknown[]): ListClash | undefined {
	const changes = entries.map(listChange)
	const whole = entries.filter(entry => wholeFormula(entry) !== undefined).length
	if (whole > 0 && changes.some(change => change !== undefined)) return 'whole'
	return type.ordered && changes.filter(change => change && change.add.length > 0).length > 1 ? 'order' : undefined
}

/**
 * 好幾個 `effect` 對同一份 list 的改法合成一個（設計 §4.2，D495 (2)）：移除取聯集，新增照順序接起來，改的以欄位為單位。前面的先算：同一筆的同一個欄位兩個都改時，兩邊的值相同才會用到這裡
 * （不同是結論衝突，呼叫端先比過），整份換掉的也一樣。合不成（{@link listClash}）、或有寫法不對的，是 undefined。
 *
 * 前面的 `where` 成立時後面的也照樣求：任何一個 `effect` 求不出值，整個結果就求不出值。
 */
export function mergedListEntry(type: StoredListType, entries: readonly unknown[]): unknown {
	const [first] = entries
	if (entries.length === 1 || (listClash(type, entries) === undefined && entries.every(entry => wholeFormula(entry) !== undefined))) return first
	if (entries.every(entry => mapSet(entry) !== undefined)) return listMap(Object.assign({}, ...entries.map(mapSet).reverse()) as Readonly<Record<string, unknown>>)
	const changes = entries.map(listChange)
	if (listClash(type, entries) !== undefined || !changes.every(change => change !== undefined)) return undefined
	const either = (conditions: readonly unknown[]) => allOf([...conditions.slice(1).filter(condition => condition !== TRUE).map(answered), anyOf(conditions)])
	const removes = changes.flatMap(({ remove }) => remove === undefined ? [] : [remove])
	const sets = changes.flatMap(({ change }) => change === undefined ? [] : [change])
	const set: Record<string, unknown> = {}
	for (const field of new Set(sets.flatMap(change => Object.keys(change.set)))) {
		set[field] = sets.filter(change => Object.hasOwn(change.set, field)).reduceRight<unknown>((rest, { where, set: own }) => where === undefined || sets.length === 1 ? own[field] : { op: 'if', condition: where, then: own[field], else: rest }, { field })
	}
	const where = sets.length === 1 ? sets[0]!.where : either(sets.map(change => change.where ?? TRUE))
	return changeEntry({
		...(removes.length === 0 ? {} : { remove: either(removes) }),
		...(sets.length === 0 ? {} : { change: { ...(where === undefined || where === TRUE ? {} : { where }), set } }),
		add: changes.flatMap(change => change.add),
	})
}

/** 一份改法真的改到哪些筆：自己移除的不改；每一筆都改時是 TRUE。沒有 `change` 時是 undefined。 */
export const changedWhen = ({ remove, change }: ListChange): unknown => change && allOf([remove === undefined ? TRUE : notOf(remove), change.where ?? TRUE])

/**
 * 每一筆照這幾個 `effect` 改完之後，改到的每個欄位的值（不管移不移除）。和 {@link mergedListEntry} 不同的是，一個 `effect` 移除的筆不算它改的：看「移除和改碰到同一筆」時，移除它的那一個的 `change` 沒有作用。
 */
export function fieldsAfter(type: StoredListType, entries: readonly unknown[]): Readonly<Record<string, unknown>> {
	const changes = entries.flatMap((entry) => {
		const { remove, change } = listChange(entry) ?? { add: [] }
		if (!change) return []
		const where = changedWhen({ ...(remove === undefined ? {} : { remove }), change, add: [] })
		return [changeEntry({ change: { ...(where === TRUE ? {} : { where }), set: change.set }, add: [] })]
	})
	return changedFields(mergedListEntry(type, changes)) ?? {}
}

/** 一個問題寫成「成立或不成立」：求得出來就成立，求不出來時整個求不出值。 */
export const answered = (question: unknown): unknown => ({ op: 'any', args: [question, notOf(question)] })
