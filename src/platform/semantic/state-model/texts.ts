import { matchesExpressionPattern, shareExpressionTexts, type ExpressionLiteral, type ExpressionTextShare } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import type { RuleClaim } from '../claim-format'
import { cellConditions, type StoredCell } from '../decision-table'
import { worldOutputs, type ExpressionWorld } from '../expression-world'
import { fieldValueType, setElementType, type StoredFieldType, type StoredNounType } from '../noun-type'
import { ENDLESS, valueSupply } from '../operation-choices'
import { columnType, comparedParts, partParents, type Comparison, type Facts } from './facts'
import { eachScalar } from './links'
import { tableColumns } from './reads'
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

/** 字面值的每一種型別怎麼寫出文字：自己就是一個字、`values` 的每一個都是，或寫不出來（數字、時間，和 enum：它的值在 enum 自己那裡收）。格式多一種時，這張表少一項，型別檢查不會過。 */
const LITERALS: Readonly<Record<ExpressionLiteral['type'], 'word' | 'words' | 'none'>> = { text: 'word', set: 'words', enum: 'none', boolean: 'none', integer: 'none', decimal: 'none', money: 'none', instant: 'none', duration: 'none' }
/** 字面值認得的欄位；集合的 `of` 是值的型別，enum 的集合沒有寫。 */
const LITERAL_WORDS: ReadonlySet<string> = new Set(['type', 'value', 'values', 'of', 'unit', 'currency'])
const SET_OF: ReadonlySet<unknown> = new Set([undefined, 'text', 'integer'])
/** 一格的條件認得的欄位：數字的範圍和有沒有值，都不是字。 */
const CELL_WORDS: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte', 'absent'])

/** 一個字面值裡的字；不認得的寫法是 undefined，不能當成沒有字。 */
export function wordsOf(literal: Readonly<Record<string, unknown>>): readonly string[] | undefined {
	const kind = Object.hasOwn(LITERALS, String(literal.type)) ? LITERALS[literal.type as ExpressionLiteral['type']] : undefined
	if (kind === undefined || Object.keys(literal).some(key => !LITERAL_WORDS.has(key))) return undefined
	if (kind === 'none') return []
	const found = kind === 'word' ? [literal.value] : SET_OF.has(literal.of) ? literal.values : undefined
	return Array.isArray(found) && found.every(item => typeof item === 'string') ? found : undefined
}

/** {@link writtenAnywhere} 找到的字，和不認得、裡面可能有字的寫法（名稱照 `constructs.ts`）：有的話主張就是沒有查完。 */
export type Written = Readonly<{ texts: ReadonlySet<string>; unclear: readonly string[] }>

/**
 * 規格裡任何地方寫出來的字，不管和主張、和哪一個名詞有沒有關係。值有限、列不完的文字都要試（D564 (4)）：少試一個就可能說錯成立，所以不認得的寫法另外列出來，不能略過。別的主張裡的不算。
 *
 * 寫得出值的位置：
 * - 式子裡的字面值（{@link LITERALS}），不看在哪裡：條件、`effect`、`choices`、公式、`definedBy`、主張、`happens` 的 `with`、`{ record }` 的欄位；
 * - 型別裡 enum 的每一個值；
 * - 起始值：純量、集合、清單和 `record` 的每一個欄位；
 * - 決策表的格子（一個或好幾個，包括 `infeasible` 的）和輸出。
 */
export function writtenAnywhere(world: ExpressionWorld, claim: RuleClaim, initial: (noun: string) => unknown): Written {
	const found = new Set<string>()
	const unclear = new Set<string>()
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) return value.forEach(walk)
		if (!isRecord(value)) return
		const { literal } = value
		// `{ record }` 的欄位可以叫 `literal`：那一個的裡面還是式子，沒有 `type`。
		if (isRecord(literal) && typeof literal.type === 'string') {
			const words = wordsOf(literal)
			if (!words) unclear.add(`literal:${literal.type}`)
			for (const word of words ?? []) found.add(word)
			return
		}
		if (value.type === 'enum' && Array.isArray(value.values)) for (const item of value.values) {
			const text = isRecord(item) ? item.value : item
			if (typeof text === 'string') found.add(text)
		}
		for (const key of Object.keys(value)) if (key !== 'claims') walk(value[key])
	}
	for (const resource of world.resources) if (!resource.deleted && ['noun', 'rule', 'operation', 'lifecycle'].includes(resource.kind)) for (const field of Object.keys(resource.data)) if (!PROSE.has(field)) walk(resource.data[field])
	walk(claim)
	for (const { id, type, deleted } of world.nouns()) if (!deleted) eachScalar(world, type, initial(id), id, (own, value) => {
		if (typeof value === 'object') unclear.add(`initial:${String(own?.type)}`)
		else if (own?.type === 'text' && typeof value === 'string') found.add(value)
	})
	const outputs = worldOutputs(world)
	for (const table of world.decisionTables()) {
		// 格子寫的是代號，不是字的欄：enum 的值、Lifecycle 的狀態、操作。
		const coded = new Set(tableColumns(table).flatMap(({ id, source }) => Object.hasOwn(source, 'lifecycleId') || Object.hasOwn(source, 'operation') || columnType(world, source)?.type === 'enum' ? [id] : []))
		const { rules, infeasible } = table.table
		for (const row of [rules, infeasible].flatMap(rows => Array.isArray(rows) ? rows as readonly unknown[] : [])) {
			if (!isRecord(row)) continue
			for (const [id, value] of Object.entries(isRecord(row.then) ? row.then : {})) if (typeof value === 'string' && outputs.get(id)?.type?.type === 'text') found.add(value)
			for (const [id, cell] of Object.entries(isRecord(row.when) ? row.when : {})) for (const condition of cellConditions(cell as StoredCell) as readonly unknown[]) {
				if (coded.has(id) && typeof condition === 'string') continue
				if (typeof condition === 'string') found.add(condition)
				else if (typeof condition !== 'boolean' && !(isRecord(condition) && Object.keys(condition).every(key => CELL_WORDS.has(key)))) unclear.add('table.cell')
			}
		}
	}
	return { texts: found, unclear: [...unclear].sort() }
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

