import { isRecord } from '../../domain/validation'
import { isFieldForm, isPositionForm, readsList } from './noun-type'

/**
 * `effect` 的 `map` 改的一筆（D463）放進平台自己組的條件時怎麼寫。
 *
 * 好幾個 `effect` 的 `map` 會合成一份、放進同一個 `forall`，但是每一個的代號（`as`，D487 (2)）是各自取的，合在一起會對不上或撞名。所以先照深度換成固定的代號：改的那一筆是
 * `item0`，裡面第一層逐筆的運算是 `item1`，依此類推。只讀得到一筆的地方不寫代號（讀位置的除外），沒有巢狀的 `map` 和原本的寫法相同。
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

/** `map` 改的欄位（欄位 ID → 運算式），代號照深度換好；不是 `map` 時是 undefined。 */
export function mapSet(entry: unknown): Readonly<Record<string, unknown>> | undefined {
	if (!isRecord(entry) || entry.op !== 'map' || !isRecord(entry.set)) return undefined
	return Object.fromEntries(Object.entries(entry.set).map(([field, value]) => [field, leveled(value, { as: entry.as, depth: 0 })]))
}

/** {@link mapSet} 的反向：合好的欄位寫成一個 `map`。 */
export const listMap = (set: Readonly<Record<string, unknown>>): unknown => ({ op: 'map', ...named(set), set })

/** `list` 的每一筆都成立；`holds` 由 {@link mapSet} 的運算式組成。 */
export const everyItem = (list: string, holds: unknown): unknown => ({ op: 'forall', list, ...named(holds), holds })

/** {@link everyItem}、{@link listMap} 裡改的那一筆的代號。 */
export const MAPPED_ITEM = `${ITEM}0`
