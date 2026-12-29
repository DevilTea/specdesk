import { UNKNOWN_VALUE, type ExpressionUnknown } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import type { ExpressionWorld } from '../expression-world'
import type { NameGroup } from './values'

/**
 * 名字可以互換（17 §6〔共識：D555〕）：換個名字算同一個狀態。規格裡寫出來的、`for` 的值和主張說的那一個主體不換。
 *
 * 兩個狀態換了名字之後相同，才會當成同一個；換得不夠好（沒有排好順序）只會多走一些狀態，不會把不同的當成相同。
 */

/** 第幾個以後的名字是固定的（`for` 的值、主張說的主體）。 */
export const FIXED_FROM = 500

export type Renaming = ReadonlyMap<string, string>

/** 主張說的那一個以外、放進來的一個主體：它叫什麼（沒有用名詞指出來的是 undefined），和它自己的資料、狀態。 */
export type One = Readonly<{ name: unknown; nouns: ReadonlyMap<string, unknown>; lifecycles: ReadonlyMap<string, number | ExpressionUnknown> }>

/** 一個狀態裡會放名字的部分。 */
export type Named = Readonly<{ exists: ReadonlyMap<string, unknown>; nouns: ReadonlyMap<string, unknown>; picked: readonly string[]; others: ReadonlyMap<string, readonly One[]> }>

type Found = Readonly<{ group: NameGroup; index: number }> | undefined
/** 每一步都要問同樣的幾個名字，記著。 */
const known = new WeakMap<readonly NameGroup[], Map<string, Found>>()
const indexIn = (groups: readonly NameGroup[], value: string): Found => {
	let own = known.get(groups)
	if (!own) known.set(groups, own = new Map())
	if (!own.has(value)) own.set(value, search(groups, value))
	return own.get(value)
}
const search = (groups: readonly NameGroup[], value: string): Found => {
	for (const group of groups) {
		const index = group.indexOf(value)
		if (index !== undefined && index < FIXED_FROM) return { group, index }
	}
	return undefined
}

const mapped = (value: unknown, change: (item: unknown) => unknown): unknown => {
	if (value === UNKNOWN_VALUE) return value
	if (Array.isArray(value)) return value.map(item => mapped(item, change))
	return isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, mapped(value[key], change)])) : change(value)
}

/** 換名字。 */
export const rename = (value: unknown, names: Renaming): unknown => names.size === 0 ? value : mapped(value, item => typeof item === 'string' ? names.get(item) ?? item : item)

export const textOf = (value: unknown): string => JSON.stringify(value, (_, item: unknown) => item === UNKNOWN_VALUE ? '\u0000unknown' : item)

/** 一個主體寫成文字；兩個一樣的主體寫出來也一樣。 */
const plainOf = (value: unknown): unknown => isRecord(value) && value.nouns instanceof Map ? [value.name, ...value.nouns.values(), ...(value.lifecycles as One['lifecycles']).values()] : value
const byText = <T>(items: readonly T[]): readonly T[] => items.length < 2 ? items : items.map(item => [textOf(plainOf(item)), item] as const).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, item]) => item)

/**
 * 清單照內容排好（有宣告順序的除外），名字照出現的先後重新編號。`names` 是舊的名字 → 新的。
 *
 * `picked` 跟著換。已經沒有地方存的名字不用記：之後給的都是全新的，能做的事只會更多。同一種的別的主體可以互換，也照內容排好。
 */
export function normalise(world: ExpressionWorld, groups: readonly NameGroup[], { exists, nouns, picked, others }: Named): Named & Readonly<{ names: Renaming }> {
	const names = new Map<string, string>()
	const next = new Map<NameGroup, number>()
	const take = (item: unknown): unknown => {
		if (typeof item !== 'string') return item
		const known = names.get(item)
		if (known !== undefined) return known
		const found = indexIn(groups, item)
		if (!found) return item
		const index = next.get(found.group) ?? 0
		next.set(found.group, index + 1)
		const name = found.group.generic(index)
		names.set(item, name)
		return name
	}
	/** 還沒有編號的名字先都當成一樣：排出來的順序就和它們叫什麼無關。 */
	const masked = (value: unknown): string => {
		if (typeof value === 'string') return names.get(value) ?? (indexIn(groups, value) ? '\u0000name' : JSON.stringify(value))
		if (Array.isArray(value)) return `[${value.map(masked).join()}]`
		if (value === UNKNOWN_VALUE) return '\u0000unknown'
		return isRecord(value) ? `{${Object.keys(value).sort().map(key => `${key}:${masked(value[key])}`).join()}}` : String(value)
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
	const numbered = (own: ReadonlyMap<string, unknown>): ReadonlyMap<string, unknown> => new Map([...own].map(([noun, value]) => [noun, sortable(noun, value) ? inOrder(value, masked, item => mapped(item, take)) : mapped(value, take)]))
	/** 清單的名字用到後面的名詞才編號的也要一致：全部編好之後再排一次。 */
	const resorted = (own: ReadonlyMap<string, unknown>): ReadonlyMap<string, unknown> => new Map([...own].map(([noun, value]) => [noun, sortable(noun, value) ? byText(value) : value]))
	const existing = new Map([...exists].map(([subject, value]) => [subject, take(value)]))
	const changed = numbered(nouns)
	/** 清單的順序不算，不然內容一樣的會排不到一起。 */
	const oneText = ({ name, nouns: own, lifecycles }: One): string => [masked(name), ...[...own].map(([noun, value]) => sortable(noun, value) ? value.map(masked).sort().join() : masked(value)), ...[...lifecycles.values()].map(masked)].join('|')
	const placed = new Map([...others].map(([subject, all]) => [subject, inOrder(all, oneText, one => ({ ...one, name: take(one.name), nouns: numbered(one.nouns) }))]))
	return { exists: existing, nouns: resorted(changed), others: new Map([...placed].map(([subject, all]) => [subject, byText(all.map(one => ({ ...one, nouns: resorted(one.nouns) })))])), picked: [...new Set(picked.flatMap(name => names.get(name) ?? (indexIn(groups, name) ? [] : [name])))].sort(), names }
}
