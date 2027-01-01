import { UNKNOWN_VALUE, type ExpressionUnknown } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import type { ExpressionWorld } from '../expression-world'
import type { NameGroup, NameKind, NamePlaces, Values } from './values'

/**
 * 名字可以互換（17 §6〔共識：D555〕）：換個名字算同一個狀態。規格裡寫出來的、`for` 的值和主張說的那一個主體不換。
 *
 * 兩個狀態換了名字之後相同，才會當成同一個；換得不夠好（沒有排好順序）只會多走一些狀態，不會把不同的當成相同。
 *
 * 文字的名字只看寫法就認得，不會和規格裡的文字撞到；整數的編號和一般的數長得一樣，只換放編號的地方（`Values.numbered`），其他地方的數照原樣。
 */

/** 第幾個以後的名字是固定的（`for` 的值、主張說的主體）。 */
export const FIXED_FROM = 500

/** 舊的名字（{@link nameKey}）→ 新的名字。 */
export type Renaming = ReadonlyMap<string, string>
/** 有哪些名字、放在哪裡。 */
export type Names = Pick<Values, 'groups' | 'numbered'>
/** 沒有名字可以換。 */
export const NO_NAMES: Names = { groups: [], numbered: () => undefined }

/** 哪一組的哪一個名字：兩組的編號可以一樣。不屬於哪一組的是 0。 */
export const nameKey = (group: NameGroup | undefined, name: string): string => `${group?.index ?? 0} ${name}`
/** {@link nameKey} 裡的名字。 */
export const nameOf = (key: string): string => key.slice(key.indexOf(' ') + 1)
/** 同一組的另一個名字。 */
export const sameGroup = (key: string, name: string): string => `${key.slice(0, key.indexOf(' ') + 1)}${name}`

/** 主張說的那一個以外、放進來的一個主體：它叫什麼（沒有用名詞指出來的是 undefined），和它自己的資料、狀態。 */
export type One = Readonly<{ name: unknown; nouns: ReadonlyMap<string, unknown>; lifecycles: ReadonlyMap<string, number | ExpressionUnknown> }>

/** 一個狀態裡會放名字的部分。 */
export type Named = Readonly<{ /** 主體的名詞 → 有沒有、是哪一個。 */ exists: ReadonlyMap<string, unknown>; nouns: ReadonlyMap<string, unknown>; picked: readonly string[]; others: ReadonlyMap<string, readonly One[]> }>

type Found = Readonly<{ group: NameGroup; kind: NameKind; index: number }> | undefined
const foundIn = (group: NameGroup, value: string): Found => {
	for (const kind of group.kinds) {
		const index = kind.indexOf(value)
		if (index !== undefined) return { group, kind, index }
	}
	return undefined
}
/** 每一步都要問同樣的幾個文字，記著。 */
const known = new WeakMap<readonly NameGroup[], Map<string, Found>>()
/** 這個字串是不是一個名字；`group` 是這個地方放哪一組整數的編號，不放的是 undefined。 */
export const nameIn = (groups: readonly NameGroup[], value: string, group: NameGroup | undefined): Found => {
	if (group) {
		return foundIn(group, value)
	}
	let own = known.get(groups)
	if (!own) known.set(groups, own = new Map())
	if (!own.has(value)) {
		let found: Found
		for (const item of groups) if (!item.integers) found ??= foundIn(item, value)
		own.set(value, found)
	}
	return own.get(value)
}
/** 可以換的名字。 */
const loose = (groups: readonly NameGroup[], value: string, group: NameGroup | undefined): Found => {
	const found = nameIn(groups, value, group)
	return found && found.index < FIXED_FROM ? found : undefined
}

const mapped = (value: unknown, at: NamePlaces | undefined, change: (item: unknown, group: NameGroup | undefined) => unknown): unknown => {
	if (value === UNKNOWN_VALUE) return value
	if (Array.isArray(value)) return value.map(item => mapped(item, at, change))
	return isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, mapped(value[key], at?.fields?.get(key), change)])) : change(value, at?.group)
}

/** 換掉名詞的這個值裡的每一個名字。 */
export const mapNames = ({ groups, numbered }: Names, noun: string, value: unknown, change: (key: string, name: NonNullable<Found>) => string | undefined): unknown => mapped(value, numbered(noun), (item, group) => {
	if (typeof item !== 'string') return item
	const found = nameIn(groups, item, group)
	return found ? change(nameKey(found.group, item), found) ?? item : item
})

/** 換名字。 */
export const rename = (names: Names, noun: string, value: unknown, to: Renaming): unknown => to.size === 0 ? value : mapNames(names, noun, value, key => to.get(key))

export const textOf = (value: unknown): string => JSON.stringify(value, (_, item: unknown) => item === UNKNOWN_VALUE ? '\u0000unknown' : item)

/** 一個主體寫成文字；兩個一樣的主體寫出來也一樣。 */
const plainOf = (value: unknown): unknown => isRecord(value) && value.nouns instanceof Map ? [value.name, ...value.nouns.values(), ...(value.lifecycles as One['lifecycles']).values()] : value
const byText = <T>(items: readonly T[]): readonly T[] => items.length < 2 ? items : items.map(item => [textOf(plainOf(item)), item] as const).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, item]) => item)

/**
 * 清單照內容排好（有宣告順序的除外），名字照出現的先後重新編號。`names` 是舊的名字 → 新的。
 *
 * `picked` 跟著換。已經沒有地方存的名字不用記：之後給的都是全新的，能做的事只會更多。同一種的別的主體可以互換，也照內容排好。
 */
export function normalise(world: ExpressionWorld, { groups, numbered: placesOf }: Names, { exists, nouns, picked, others }: Named): Named & Readonly<{ names: Renaming }> {
	const names = new Map<string, string>()
	const next = new Map<NameKind, number>()
	const take = (item: unknown, group: NameGroup | undefined): unknown => {
		if (typeof item !== 'string') return item
		const found = loose(groups, item, group)
		if (!found) return item
		const key = nameKey(found.group, item)
		const known = names.get(key)
		if (known !== undefined) return known
		const index = next.get(found.kind) ?? 0
		next.set(found.kind, index + 1)
		const name = found.kind.generic(index)
		names.set(key, name)
		return name
	}
	/** 還沒有編號的名字先都當成一樣：排出來的順序就和它們叫什麼無關。 */
	const masked = (value: unknown, at: NamePlaces | undefined): string => {
		if (typeof value === 'string') {
			const found = loose(groups, value, at?.group)
			return found ? names.get(nameKey(found.group, value)) ?? '\u0000name' : JSON.stringify(value)
		}
		if (Array.isArray(value)) return `[${value.map(item => masked(item, at)).join()}]`
		if (value === UNKNOWN_VALUE) return '\u0000unknown'
		return isRecord(value) ? `{${Object.keys(value).sort().map(key => `${key}:${masked(value[key], at?.fields?.get(key))}`).join()}}` : String(value)
	}
	/** 照遮掉名字的內容，一次放最小的那一個：放進去的會決定名字，後面的順序就分得出來。 */
	const inOrder = <T>(items: readonly T[], look: (item: T) => string, put: (item: T) => T): readonly T[] => {
		const rest = [...items]
		const found: T[] = []
		while (rest.length > 0) {
			let least = 0
			let text = rest.length > 1 ? look(rest[0]!) : ''
			for (let at = 1; at < rest.length; at++) {
				const other = look(rest[at]!)
				if (other < text) [least, text] = [at, other]
			}
			found.push(put(rest.splice(least, 1)[0]!))
		}
		return found
	}
	const sortable = (noun: string, value: unknown): value is readonly unknown[] => {
		const type = world.noun(noun)?.type
		return Array.isArray(value) && value.length > 1 && !(type?.type === 'list' && type.ordered)
	}
	const numbered = (own: ReadonlyMap<string, unknown>): ReadonlyMap<string, unknown> => new Map([...own].map(([noun, value]) => {
		const at = placesOf(noun)
		return [noun, sortable(noun, value) ? inOrder(value, item => masked(item, at), item => mapped(item, at, take)) : mapped(value, at, take)]
	}))
	/** 清單的名字用到後面的名詞才編號的也要一致：全部編好之後再排一次。 */
	const resorted = (own: ReadonlyMap<string, unknown>): ReadonlyMap<string, unknown> => new Map([...own].map(([noun, value]) => [noun, sortable(noun, value) ? byText(value) : value]))
	const existing = new Map([...exists].map(([subject, value]) => [subject, take(value, placesOf(subject)?.group)]))
	const changed = numbered(nouns)
	/** 清單的順序不算，不然內容一樣的會排不到一起。 */
	const oneText = (subject: string, { name, nouns: own, lifecycles }: One): string => [masked(name, placesOf(subject)), ...[...own].map(([noun, value]) => sortable(noun, value) ? value.map(item => masked(item, placesOf(noun))).sort().join() : masked(value, placesOf(noun))), ...[...lifecycles.values()].map(value => masked(value, undefined))].join('|')
	const placed = new Map([...others].map(([subject, all]) => [subject, inOrder(all, one => oneText(subject, one), one => ({ ...one, name: take(one.name, placesOf(subject)?.group), nouns: numbered(one.nouns) }))]))
	return { exists: existing, nouns: resorted(changed), others: new Map([...placed].map(([subject, all]) => [subject, byText(all.map(one => ({ ...one, nouns: resorted(one.nouns) })))])), picked: [...new Set(picked.flatMap((key) => {
		const name = names.get(key)
		const own = groups.find(group => nameKey(group, nameOf(key)) === key)
		const index = own && foundIn(own, nameOf(key))?.index
		return name !== undefined ? [sameGroup(key, name)] : index !== undefined && index < FIXED_FROM ? [] : [key]
	}))].sort(), names }
}
