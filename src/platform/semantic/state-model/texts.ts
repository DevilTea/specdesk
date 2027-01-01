import { matchesExpressionPattern, shareExpressionTexts, type ExpressionTextShare } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import { isUuidV7 } from '../../../domain/uuid-v7'
import type { RuleClaim } from '../claim-format'
import { worldOutputs, type ExpressionWorld } from '../expression-world'
import { fieldValueType, setElementType, type StoredFieldType, type StoredNounType } from '../noun-type'
import { ENDLESS, valueSupply } from '../operation-choices'
import { comparedParts, partParents, type Comparison, type Facts } from './facts'
import { eachScalar } from './links'
import { placeKey, type Place } from './terms'

/**
 * 有樣式、有長度的文字試哪些（17 §1.1、§5.1「名字」〔共識：D564 (4)(5)〕）。
 *
 * 寫法相同（{@link TextFormat.key}）的文字是同一種。互相存入的幾種連成一組時，同一個字放得進哪幾種不一定，所以照「剛好放得進哪幾種」分成幾塊，每一塊都要試到。
 */
export type TextFormat = Readonly<{ key: string; pattern: string | undefined; maxLength: number | undefined; supply: ReturnType<typeof valueSupply> }>

/** 一個地方放的純量：`set` 看它的元素，`ref` 看它指的識別欄位。 */
export const scalarAt = (world: ExpressionWorld, type: Place['type']): StoredFieldType | undefined => (type?.type === 'set' ? setElementType(type, world.universe, world.lists) : fieldValueType(type as StoredFieldType | undefined, world.lists)) as StoredFieldType | undefined

/** 這個地方放的是哪一種文字；不是文字的是 undefined。 */
export function textFormat(world: ExpressionWorld, from: StoredNounType | StoredFieldType | undefined): TextFormat | undefined {
	const type = scalarAt(world, from)
	if (type?.type !== 'text') return undefined
	const { pattern, maxLength } = type
	return { key: JSON.stringify([pattern ?? null, maxLength ?? null]), pattern, maxLength, supply: valueSupply(type, world.lists) }
}

const fitting = new Map<string, Map<string, boolean>>()
/** 這個字放得進這一種。 */
export function fitsText({ key, pattern, maxLength }: TextFormat, text: string): boolean {
	if (pattern === undefined) return maxLength === undefined || [...text].length <= maxLength
	let known = fitting.get(key)
	if (!known || known.size > 10_000) fitting.set(key, known = new Map())
	let found = known.get(text)
	if (found === undefined) known.set(text, found = (maxLength === undefined || [...text].length <= maxLength) && matchesExpressionPattern(pattern, text))
	return found
}

const shares = new Map<string, readonly ExpressionTextShare[] | undefined>()
/** 幾種文字重疊成哪幾塊；算不出來的是 undefined。 */
function sharesOf(formats: readonly TextFormat[]): readonly ExpressionTextShare[] | undefined {
	const key = formats.map(format => format.key).join()
	if (!shares.has(key)) {
		if (shares.size >= 256) shares.clear()
		shares.set(key, formats.length > MOST_FORMATS ? undefined : shareExpressionTexts(formats, ENDLESS - 1n))
	}
	return shares.get(key)
}

/** 一組裡最多幾種寫法；更多的不查。 */
const MOST_FORMATS = 5
/** 一塊裡只有這麼多個以內時全部都試。 */
const FEW = 16n
/** 列不完的一塊，試幾個沒有寫出來的。 */
const OTHERS = 5

/** 一組連在一起的文字試哪些。 */
export type TextPlan = Readonly<{
	/** 值有限的每一種試哪些；`complete` 是全部都試了。 */
	finite: ReadonlyMap<string, Readonly<{ values: readonly string[]; complete: boolean }>>
	/** 值用不完、又有一塊沒有全部試的那幾種：和值有限的重疊的那一塊，或幾種重疊剩下有限個。 */
	partial: ReadonlySet<string>
	/** 每一塊用不完的：放得進哪幾種，和一直列下去的字。 */
	endless: readonly Readonly<{ formats: ReadonlySet<string>; texts: () => Generator<string> }>[]
	/** 要當成寫出來的試的字：值有限的那幾種試的，和數得完的那幾塊。 */
	tried: readonly string[]
}>

/** `written` 是規格裡寫出來的字：放得進去的都試，另外試的要避開它們。算不出重疊成哪幾塊時是 undefined。 */
export function planTexts(formats: readonly TextFormat[], written: ReadonlySet<string>): TextPlan | undefined {
	const found = sharesOf(formats)
	if (!found) return undefined
	const limited = new Set(formats.filter(({ supply }) => supply === 'runsOut').map(({ key }) => key))
	const tried = new Set<string>()
	const open = new Set<string>()
	const endless: { formats: ReadonlySet<string>; texts: () => Generator<string> }[] = []
	for (const { members, count, texts } of found) {
		const own = new Set(formats.flatMap(({ key }, at) => members[at] ? [key] : []))
		if (typeof count === 'bigint' && count <= FEW) for (const text of texts()) tried.add(text)
		else if (typeof count !== 'bigint' && ![...own].some(key => limited.has(key))) endless.push({ formats: own, texts })
		else {
			for (const key of own) open.add(key)
			let left = OTHERS
			for (const text of texts()) {
				if (written.has(text)) continue
				tried.add(text)
				if (--left === 0) break
			}
		}
	}
	const finite = new Map(formats.filter(({ key }) => limited.has(key)).map((format) => {
		const values = new Set([...tried, ...written].filter(text => fitsText(format, text)))
		return [format.key, { values: [...values].sort(), complete: !open.has(format.key) }]
	}))
	for (const { values } of finite.values()) for (const text of values) tried.add(text)
	return { finite, partial: new Set([...open].filter(key => !limited.has(key))), endless, tried: [...tried].sort() }
}

/** 寫不出值的欄位：說明和追溯。主張讀得到的內容沒有它們（`claim-slice.ts` 的 `STATE_UNREAD_FIELDS`），讀了會讓結果靠沒有算進鍵的東西。 */
const PROSE: ReadonlySet<string> = new Set(['title', 'definition', 'statement', 'notes', 'rank', 'derivedFrom', 'constrains', 'normalizationNotNeeded', 'decisionTableExample'])

/**
 * 規格裡任何地方寫出來的字，不管和主張、和哪一個名詞有沒有關係：寫死的值、enum 的每一個值、起始值、決策表的格子和輸出。值有限、列不完的文字都要試（D564 (4)）。別的主張裡的不算。
 */
export function writtenAnywhere(world: ExpressionWorld, claim: RuleClaim, initial: (noun: string) => unknown): ReadonlySet<string> {
	const found = new Set<string>()
	const note = (text: unknown) => void (typeof text === 'string' && found.add(text))
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) return value.forEach(walk)
		if (!isRecord(value)) return
		const { literal } = value
		if (isRecord(literal)) {
			if (literal.type === 'text') note(literal.value)
			else if (Array.isArray(literal.values)) literal.values.forEach(note)
			return
		}
		if (value.type === 'enum' && Array.isArray(value.values)) for (const item of value.values) note(isRecord(item) ? item.value : item)
		for (const key of Object.keys(value)) if (key !== 'claims') walk(value[key])
	}
	for (const resource of world.resources) if (!resource.deleted && ['noun', 'rule', 'operation', 'lifecycle'].includes(resource.kind)) for (const field of Object.keys(resource.data)) if (!PROSE.has(field)) walk(resource.data[field])
	walk(claim)
	for (const { id, type, deleted } of world.nouns()) if (!deleted) eachScalar(world, type, initial(id), id, (own, value) => void (own?.type === 'text' && note(value)))
	const outputs = worldOutputs(world)
	for (const { table } of world.decisionTables()) for (const row of Array.isArray(table.rules) ? table.rules : []) {
		if (!isRecord(row)) continue
		for (const [id, value] of Object.entries(isRecord(row.then) ? row.then : {})) if (outputs.get(id)?.type?.type === 'text') note(value)
		// 格子寫的是 enum 的 ID 時，不是字。
		for (const cell of Object.values(isRecord(row.when) ? row.when : {}).flat()) if (typeof cell === 'string' && !isUuidV7(cell)) note(cell)
	}
	return found
}

/** 兩邊的文字寫法不同的比較（17 §5.1〔共識：D564 (5)〕），和是哪些地方：比不出相不相等。`if` 的兩支各算一種，只要有一對不同就是。 */
export function unlikeTexts(world: ExpressionWorld, facts: Facts): readonly Readonly<{ comparison: Comparison; places: readonly Place[] }>[] {
	return facts.comparisons.flatMap((comparison) => {
		const places = new Map<string, Place>()
		for (const parts of comparedParts(world, facts, comparison)) {
			const [first = [], ...rest] = parts.map(part => partParents(facts, part, comparison.context).flatMap(({ place }) => textFormat(world, place.type) ? [place] : []))
			for (const left of first) for (const right of rest.flat()) if (textFormat(world, left.type)!.key !== textFormat(world, right.type)!.key) for (const place of [left, right]) places.set(placeKey(place), place)
		}
		return places.size > 0 ? [{ comparison, places: [...places.values()] }] : []
	})
}

