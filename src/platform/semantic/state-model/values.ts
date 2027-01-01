import { UNKNOWN_VALUE } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import type { RuleClaim } from '../claim-format'
import { compiledName } from '../decision-table-compile'
import { compiledInputs } from '../expression-compile'
import type { ExpressionWorld } from '../expression-world'
import { INITIAL_FIELD, initialSchemaValue, OUTSIDE_FIELD } from '../noun-state'
import { fieldValueType, mayLack, setElementType, type StoredFieldType, type StoredNounType } from '../noun-type'
import { apartNumbers } from './apart'
import { comparedPlaces } from './compared'
import { amountsOf, ARITHMETIC_OPS, comparedParts, exactPlace, fixedValues, givenRead, isSetting, outputValues, partComputes, partParents, readPlaces, referenceOf, storedPart, visitThrough, type Comparison, type Facts, type Source } from './facts'
import { eachScalar, isDecimal, linkNames, nameKind, relatedPlaces, writtenTexts, type NameLinks } from './links'
import { boundsOf, difference, isNumeric, largest, less, linearOf, minus, numberOf, order, over, plus, smallest, spanOf, stepOf, times, whole, wholeText, writeNumber, ZERO, type Linear, type NumericType, type Rational } from './numbers'
import { poolsOf, type Pool } from './pools'
import { linkedNumbers, oneOf, type Linked, type Relation } from './linked'
import { limited, wordKind, type Relevant, type SpentKind } from './relevant'
import { creatorsOf, identifies, ownerOf } from './subjects'
import { nounPlace, placeKey, visit, type Item, type Place } from './terms'
import { fitsText, planTexts, scalarAt, textFormat, writtenAnywhere, type TextFormat } from './texts'

/**
 * 每一個值試哪些（17 §5.1「數字的候選值」「時間點的候選值」「名字」〔共識：D555、D559、D564、D566〕），和會自己加減的數最多看到多少。
 *
 * `complete` 是型別的每一個值都試了，或沒有試的和試過的走法一樣。種類太多、整個當成不知道的（清單、`record`、期間）是 `UNKNOWN_VALUE`，也算 `complete`：不知道就包含了每一個值。
 */
export type Domain = Readonly<{ values: readonly unknown[]; complete: boolean }>

/**
 * 一組裡可以互換的一類名字。一組裡只有一種寫法時只有一類；好幾種寫法的文字互相存入時，照「剛好放得進哪幾種」分（`texts.ts`），同一類的才能互換。
 */
export type NameKind = Readonly<{
	generic: (index: number) => string
	/** 是第幾個；不是的是 undefined。整數的編號和一般的數長得一樣，只能拿這一組的地方放的值來問。 */
	indexOf: (value: unknown) => number | undefined
	/** 放得進這個名詞。 */
	fits: (noun: string) => boolean
}>

/** 名字的一組：只比一不一樣的文字和編號。`reserved` 是規格裡寫出來的，不能換；其他的同一類（{@link NameKind}）可以互換。 */
export type NameGroup = Readonly<{
	index: number
	reserved: readonly string[]
	/**
	 * 這一組沒有寫出來、但是 `fresh` 挑不到的值（{@link Values.barred}），照哪幾個 `fresh` 挑不到分成幾類。
	 *
	 * 同一類的只有「`fresh` 挑不挑得到」和一般的名字不同，互相對調什麼都不會變，所以和一般的名字一樣，每次多試一個還沒有用到的就夠。只有挑不到看得出來時才有（`relevant.ts` 的 `sought`）。
	 */
	barred: readonly (readonly string[])[]
	/** 這一組在存下來的資料裡的每一個地方。 */
	stored: readonly Place[]
	/** 編號是整數：不同種類之間當成不會重複（D559）。 */
	integers: boolean
	kinds: readonly NameKind[]
	/** 這個名詞放得進的每一類，各一個第 `index` 個名字。 */
	newAt: (noun: string, index: number) => readonly string[]
}>

/** 一個名詞裡，哪些地方放的是整數的編號（{@link NameGroup}）：這個值本身，或它的欄位（編譯後的名稱）。清單和 `set` 的每一個元素都一樣。 */
export type NamePlaces = Readonly<{ group?: NameGroup | undefined; fields?: ReadonlyMap<string, NamePlaces> | undefined }>

/** 會自己加減的一個數看到多少為止；`up`、`down` 是一次最多加減多少，看不出來時是 undefined；`type` 是型別自己寫的上下限。 */
export type Bound = Readonly<{ min: Rational; max: Rational; up: Rational | undefined; down: Rational | undefined; place: Place; type: ReturnType<typeof boundsOf> }>
export type Bounds = ReadonlyMap<string, Bound>

export type Values = Readonly<{
	/** 不是名字的值要試的；是名字時由走狀態的那一層照現在有哪些名字給。 */
	domain: (noun: string) => Domain
	group: (place: Place | string) => NameGroup | undefined
	groups: readonly NameGroup[]
	/** 結論靠「不同的整數編號之間當成不會重複」的是哪幾種編號（`placeKey`，{@link apartNumbers}）。 */
	apart: readonly string[]
	/** 哪幾種值，被別人用掉就看得出來：`relevant.ts` 列的，而且挑的值有地方拿去比（{@link comparedPlaces}）。 */
	spent: Relevant['spent']
	/** 哪幾種值，挑不到某一個就看得出來，而且挑的值有地方拿去比。 */
	sought: Relevant['sought']
	/** 是哪幾個 `fresh` 挑的名詞。 */
	soughtPicks: ReadonlySet<string>
	/** 用 `fresh` 挑這個名詞時一定不會挑到的（17 §1.1）：一開始的資料裡的識別值，不管哪一份清單；文字還有規格裡寫出來、跟它有關的。 */
	barred: (noun: string) => ReadonlySet<unknown>
	/** 照字面是哪一個值：enum 和文字的字相同就是同一個，整數和文字不能比（17 §1.1〔共識：D587 (1)〕）。不會和 `fresh` 挑的一樣的是 undefined。 */
	word: (type: StoredNounType | StoredFieldType | undefined, value: unknown) => string | undefined
	/** 這個地方放的值照字面和這一組寫出來的名字撞得到，卻不是同一組。 */
	clashes: (place: Place, group: NameGroup) => boolean
	/** 存下來、和 `fresh` 挑的這個名詞有關的地方：現在存著的值也不會挑到（{@link relatedPlaces}）。 */
	related: (noun: string) => readonly Place[]
	/** 這個地方在哪一組值用得完的（{@link poolsOf}）；相關的操作沒有用 `fresh` 挑那一組時沒有。 */
	pool: (place: Place | string) => Pool | undefined
	/** 值用得完的裡，照字面是哪一個值；沒有值的、不知道的是 undefined。 */
	spentKey: (type: StoredNounType | StoredFieldType | undefined, value: unknown) => string | undefined
	/** 這個名詞的型別的每一個值（{@link Values.spentKey}）；太多、沒有全部試的是 undefined。 */
	everyKey: (noun: string) => readonly string[] | undefined
	/** 型別的每一個值都試了，或沒有試的和試過的走法一樣（{@link Domain.complete}）；名字也算。 */
	tried: (noun: string) => boolean
	/** 算不出有幾個值的文字（17 §1.1〔共識：D564 (4)〕）。`joined` 是和別的地方連在一起，沒有地方讀也算用到。 */
	uncounted: readonly Readonly<{ place: Place; joined: boolean }>[]
	/** 有樣式或長度的文字要試規格裡寫出來的每一個字；這些是不認得、裡面可能有字的寫法。 */
	unclear: readonly string[]
	/** 這個值合這個名詞的型別。 */
	fits: (noun: string, value: string) => boolean
	/** 這個名詞裡放整數編號的地方；沒有的是 undefined。 */
	numbered: (noun: string) => NamePlaces | undefined
	/** 規格裡寫出來、合這個名詞的型別的名字。 */
	written: (noun: string) => readonly string[]
	/** 整個執行中不變的名詞的值。 */
	constant: (noun: string) => unknown
	initial: (noun: string) => unknown
	/** 會自己加減的地方看到多少為止；沒有的不用限定。 */
	bounds: Bounds
	/** 這個比較左邊減右邊，讀到的地方是 `placeKey`；拆不開時是 undefined。 */
	linear: (comparison: Pick<Comparison, 'args' | 'items' | 'context'>, substitute?: ReadonlyMap<string, Linear>) => Linear | undefined
	/** 剛好相等的那一組換算得出來，而且都試了（{@link linkedNumbers}）：兩邊都是加減、乘上不會變的數。 */
	derived: (comparison: Comparison) => boolean
	/** 和不會變的數比的參數：候選值在每一段都有代表，等於全部試過。 */
	settled: (operation: string, noun: string) => boolean
	/** 這裡還不會走的寫法讀到的名詞：文字比先後、比樣式。 */
	unsupported: readonly string[]
}>

const PLAIN_TEXT = JSON.stringify([null, null])
/** 沒有樣式的文字放得下這麼多個字元時，名字照編號寫。 */
const PLAIN = 24
/** 型別只有這麼多個值以內時全部都試。 */
const SMALL = 16n
/** `linear` 裡決策表的輸出的名稱：值是寫死的那幾個。 */
const OUTPUT = 'output:'
const ORDERINGS: ReadonlySet<unknown> = new Set(['gt', 'gte', 'lt', 'lte'])

/**
 * 哪些地方要照數字處理，不能只當成名字（`counted`，{@link placeKey}）：自己的值拿去算、比大小、和小數或算出來的數比。這些地方要的是剛好某一個數，所以照數字處理的 `fresh` 也是指定了值（`relevant.ts` 的 `pinnedPicks`）。
 * `odd` 是準備的名字不夠用的文字。
 */
export function numericPlaces(world: ExpressionWorld, facts: Facts, links: NameLinks): Readonly<{ counted: Set<string>; odd: ReadonlySet<string> }> {
	const counted = new Set<string>()
	/** 拿自己的值去算、去比的；`count` 的 `where` 裡讀到的不算，那裡另外看。 */
	const operands = (value: unknown, items: Item | undefined, context: Comparison['context']) => facts.parents(value, items, context).map(item => item.place)
	const calculated = (value: unknown, items: Item | undefined, context: Comparison['context']) => {
		for (const place of operands(value, items, context)) counted.add(placeKey(place))
	}
	const odd = new Set<string>()
	for (const { value, items, context } of facts.bodies) visit(world, value, items, (node, own) => {
		if (ARITHMETIC_OPS.has(node.op) || ORDERINGS.has(node.op) || node.op === 'min' || node.op === 'max' || node.op === 'sum') calculated(node, own, context)
		if (node.op === 'collect') for (const item of Array.isArray(node.orderBy) ? node.orderBy : []) if (isRecord(item)) calculated(item.by, own, context)
		// 文字比先後、比樣式、換大小寫：準備的名字不夠用。
		if (ORDERINGS.has(node.op) || node.op === 'matches' || node.op === 'foldCase' || node.op === 'min' || node.op === 'max') for (const place of operands(node, own, context)) if (nameKind(world, place.type) === 'text') odd.add(place.noun)
	})
	for (const { source, context } of facts.columns) calculated(source, undefined, context)
	// 整數和小數比、存進小數：小數不當成名字，要試到剛好一樣的那個數，整數這一邊也照數字處理。
	// 和算出來的數（`count`）比、存進算出來的數也是：那個數不在寫出來的裡面，當成名字就試不到剛好一樣的時候。
	for (const comparison of facts.comparisons) for (const parts of comparedParts(world, facts, comparison)) {
		const from = parts.flatMap(part => partParents(facts, part, comparison.context))
		if (from.some(({ place }) => isDecimal(world, place.type)) || parts.some(part => partComputes(world, part, comparison.context))) for (const { place } of from) counted.add(placeKey(place))
	}
	for (const [key, sources] of facts.sources) for (const source of sources) {
		const part = storedPart(world, source)
		if (isDecimal(world, facts.places.get(key)!.type)) for (const { place } of partParents(facts, part, source.context)) counted.add(placeKey(place))
		if (partComputes(world, part, source.context)) counted.add(key)
	}
	for (const key of links.uncertain) counted.add(key)
	return { counted, odd }
}

export function valuesOf(world: ExpressionWorld, facts: Facts, relevant: Relevant, claim: RuleClaim): Values {
	const constants = new Map<string, unknown>()
	const initial = (noun: string): unknown => {
		const found = world.noun(noun)
		if (!found?.type || !Object.hasOwn(found.data, INITIAL_FIELD)) return undefined
		if (found.data.initial === null) return null
		return compiledInputs(world, new Set([noun]), new Map([[noun, initialSchemaValue(found.data.initial, found.type, world)]]))[compiledName(noun)]
	}
	const constant = (noun: string): unknown => {
		if (!constants.has(noun)) constants.set(noun, isSetting(world, noun) ? initial(noun) : undefined)
		return constants.get(noun)
	}

	/** 決策表的一個輸出寫死的每一個數；不是數字的輸出沒有。 */
	const outputNumbers = (id: string): readonly Rational[] => outputValues(world, id).flatMap(({ value }) => numberOf(value) ?? [])

	// ---- 加減的式子 ----
	/** `known` 是這一題拆過的公式，每一個只拆一次；繞圈的是 B 級的錯，當成拆不開。 */
	const leafOf = (items: Item | undefined, context: Comparison['context'], substitute?: ReadonlyMap<string, Linear>, known = new Map<string, Linear | undefined>()) => (node: Readonly<Record<string, unknown>>): Linear | string | undefined => {
		const place = exactPlace(world, node, items, context)
		if (typeof node.noun === 'string' && !context.given.has(node.noun)) {
			const value = numberOf(constant(node.noun))
			if (value) return { constant: value, terms: new Map() }
		}
		if (!place || !isNumeric(fieldValueType(place.type as StoredFieldType, world.lists))) {
			const to = node.follow === undefined ? referenceOf(world, node, context.given) : undefined
			if (to?.kind === 'output' && outputNumbers(to.target).length > 0) return `${OUTPUT}${to.target}`
			if (to?.kind !== 'formula') return undefined
			if (!known.has(to.target)) {
				known.set(to.target, undefined)
				known.set(to.target, linearOf(world.definition(to.target)?.element.formula?.expression, leafOf(undefined, context, substitute, known)))
			}
			return known.get(to.target)
		}
		// 逐筆的運算裡，不同代號的同一個欄位不是同一個值。
		const key = `${placeKey(place)}${typeof node.field === 'string' && node.of !== undefined ? `@${String(node.of)}` : ''}`
		return substitute?.get(placeKey(place)) ?? key
	}
	const linear: Values['linear'] = ({ args, items, context }, substitute) => args.length === 2 ? difference(args[0], args[1], leafOf(items, context, substitute)) : undefined

	// ---- 規格裡出現的每一個數（算得出來的常數也算） ----
	const numbers: Rational[] = [ZERO, whole(1), whole(2)]
	const moments: Rational[] = []
	const spans: Rational[] = []
	const literal = (value: Readonly<Record<string, unknown>>) => {
		const number = numberOf(value.value)
		if (!number) return
		if (value.type === 'instant') moments.push(number)
		else if (value.type === 'duration') spans.push(number)
		else numbers.push(number)
	}
	/** 比的、算的是時間點或期間，不是數字。 */
	const timed = (value: unknown, items: Item | undefined, context: Comparison['context']): boolean => {
		let found = readPlaces(world, facts, value, items, context).some(({ type }) => type?.type === 'instant' || type?.type === 'duration')
		visitThrough(world, value, items, context.given, 'value', node => void (found ||= isRecord(node.literal) && (node.literal.type === 'instant' || node.literal.type === 'duration')))
		return found
	}
	for (const noun of relevant.nouns.keys()) eachScalar(world, world.noun(noun)?.type, initial(noun), noun, (type, value) => {
		if (type && isNumeric(type)) literal({ type: type.type, value })
	})
	for (const { value, items, context } of facts.bodies) visit(world, value, items, (node, own) => {
		if (isRecord(node.literal)) for (const item of fixedValues(world, node, own, context.given)) literal(item)
		if (!ARITHMETIC_OPS.has(node.op)) return
		const found = linearOf(node, leafOf(own, context))
		if (!found) return
		if (!timed(node, own, context)) return void numbers.push(found.constant)
		// 寫死的日期加減期間還是日期；兩個日期的差是期間。
		const dated = (Array.isArray(node.args) ? node.args : []).filter((arg) => {
			let instant = false
			visitThrough(world, arg, own, context.given, 'value', inner => void (instant ||= isRecord(inner.literal) && inner.literal.type === 'instant'))
			return instant
		}).length
		;(dated === 1 ? moments : spans).push(found.constant)
	})
	for (const { numbers: cells } of facts.columns) for (const cell of cells) numbers.push(numberOf(cell)!)
	for (const item of facts.outputs) literal(item)
	/** 互相比的值最多有幾個連在一起。 */
	const compared = new Map<string, Set<string>>()
	/** 一個比較的差；整筆比的是每一個欄位的，有好幾支時每一支都算。 */
	const gaps = (comparison: Comparison): readonly Readonly<{ found: Linear; time: boolean }>[] => {
		const { context } = comparison
		const own = linear(comparison)
		if (own) return [{ found: own, time: timed(comparison.args, comparison.items, context) }]
		return comparedParts(world, facts, comparison).flatMap((parts) => {
			if (parts.length !== 2) return []
			const [left, right] = parts.map(({ places, written }) => [
				...places.flatMap(place => isNumeric(fieldValueType(place.type as StoredFieldType, world.lists)) ? [{ found: { constant: ZERO, terms: new Map([[placeKey(place), whole(1)]]) }, time: place.type?.type === 'instant' || place.type?.type === 'duration' }] : []),
				...written.flatMap(({ value, items }) => {
					const found = linearOf(value, leafOf(items, context))
					return found ? [{ found, time: timed(value, items, context) }] : []
				}),
			])
			return left!.flatMap(one => right!.map(other => ({ found: less(one.found, other.found), time: one.time || other.time })))
		})
	}
	for (const comparison of facts.comparisons) for (const { found, time } of gaps(comparison)) {
		for (const by of found.terms.values()) (!time ? numbers : found.terms.size === 1 ? moments : spans).push(over(minus(found.constant), by))
		const keys = [...found.terms.keys()]
		if (keys.length < 2) continue
		const joined = new Set(keys.flatMap(key => [key, ...compared.get(key) ?? []]))
		for (const key of joined) compared.set(key, joined)
	}
	const chain = Math.max(0, ...[...compared.values()].map(item => item.size))

	/**
	 * 每個地方另外要試的數：和它比的數、它的值會存進去的地方的型別上下限（`n := q + 5` 的上限是 100 時是 95），和沿著條件換算過來的（{@link linkedNumbers}）。
	 */
	const link = (): Linked => {
		const seeds = new Map<string, Rational[]>()
		const seed = (key: string, ...values: readonly Rational[]) => void seeds.set(key, [...seeds.get(key) ?? [], ...values])
		const relations: Relation[] = []
		const plainKey = (term: string) => term.split('@')[0]!
		for (const [key, place] of facts.places) if (isNumeric(place.type)) {
			for (const end of Object.values(boundsOf(place.type))) if (end) seed(key, end)
			seed(key, ...valuesAt(initial(place.noun), place.fields).flatMap(value => numberOf(value) ?? []))
		}
		for (const comparison of facts.comparisons) for (const { found } of gaps(comparison)) {
			const terms = [...found.terms].map(([term, by]) => [plainKey(term), by] as const)
			for (const [key, by] of terms) if (terms.length === 1) seed(key, over(minus(found.constant), by))
			for (const [key] of terms) if (key.startsWith(OUTPUT)) seed(key, ...outputNumbers(key.slice(OUTPUT.length)))
			if (terms.length > 1) relations.push({ constant: found.constant, terms })
		}
		for (const [key, sources] of facts.sources) if (isNumeric(facts.places.get(key)!.type)) for (const source of sources) {
			const part = storedPart(world, source)
			for (const { place } of partParents(facts, part, source.context)) relations.push({ constant: ZERO, terms: [oneOf(key, -1), oneOf(placeKey(place))] })
			for (const { value, items } of part.written) for (const branch of branches(value)) {
				const found = linearOf(branch, leafOf(items, source.context))
				if (found && found.terms.size > 0 && (found.terms.size > 1 || found.constant.top !== 0n || [...found.terms.values()].some(by => order(by, whole(1)) !== 0))) relations.push({ constant: found.constant, terms: [oneOf(key, -1), ...[...found.terms].map(([term, by]) => [plainKey(term), by] as const)] })
			}
		}
		return linkedNumbers(relations, seeds, (key) => {
			const type = (facts.places.get(key) ?? nounPlace(world, key)).type
			return isNumeric(type) ? stepOf(type) : whole(1)
		})
	}
	let linkedOnce: Linked | undefined
	const linked = (): Linked => linkedOnce ??= link()

	const derived: Values['derived'] = (comparison) => {
		const found = linear(comparison)
		if (found) return [...found.terms.keys()].every(term => !linked().cut.has(term.split('@')[0]!))
		const parts = comparison.args.length === 2 ? comparedParts(world, facts, comparison) : []
		return parts.length > 0 && parts.every(own => own.every(({ places, written, computed }) => (!computed || written.length === 0) && places.every(place => !linked().cut.has(placeKey(place))) && written.every(({ value, items }) => linearOf(value, leafOf(items, comparison.context)) !== undefined)))
	}

	const numeric = (type: NumericType, noun: string): Domain => {
		const { min, max } = boundsOf(type)
		const step = stepOf(type)
		const every = everyNumber(type)
		if (every) return { values: every, complete: true }
		// 期間當成參數時種類太多（17 §5.1）。
		if (type.type === 'duration') return { values: [UNKNOWN_VALUE], complete: true }
		const dates = moments.filter(item => order(item, whole(-62_135_596_800n)) >= 0 && order(item, whole(253_402_300_799n)) <= 0)
		const bases = type.type === 'instant' ? (dates.length > 0 ? dates : [whole(946_684_800n)]) : numbers
		const shifts = type.type === 'instant' ? [ZERO, ...spans, ...spans.map(minus)] : [ZERO]
		const near = new Map<string, Rational>()
		const put = (value: Rational) => {
			// 不在格點上的數：前後各一格。
			const scaled = over(value, step)
			const down = times({ top: scaled.top >= 0n || scaled.top % scaled.bottom === 0n ? scaled.top / scaled.bottom : scaled.top / scaled.bottom - 1n, bottom: 1n }, step)
			for (const by of [-1, 0, 1]) add(plus(down, times(step, whole(by))))
			if (scaled.bottom !== 1n) add(plus(down, times(step, whole(2))))
		}
		const add = (value: Rational) => {
			if ((min && order(value, min) < 0) || (max && order(value, max) > 0)) return
			const text = writeNumber(type, value)
			if (text !== undefined) near.set(text, value)
		}
		for (const base of bases) for (const shift of shifts) put(plus(base, shift))
		// 存進去會剛好在型別裡、剛好超出的，也要試（§1.5）。
		for (const end of [min, max, ...linked().numbers.get(noun) ?? []]) if (end) put(end)
		for (const [end, direction] of [[largest([...near.values()]), 1], [smallest([...near.values()]), -1]] as const) for (let by = 1; end && by <= chain; by++) add(plus(end, times(step, whole(by * direction))))
		const values = [...near].sort(([, left], [, right]) => order(left, right)).map(([text]) => text)
		return { values, complete: false }
	}

	const domains = new Map<string, Domain>()
	const domain = (noun: string): Domain => {
		let found = domains.get(noun)
		if (!found) {
			const type = world.noun(noun)?.type
			const own = plain(type, noun)
			domains.set(noun, found = type && mayLack(type) && !own.values.includes(UNKNOWN_VALUE) ? { values: [null, ...own.values], complete: own.complete } : own)
		}
		return found
	}
	const plain = (from: StoredNounType | StoredFieldType | undefined, noun: string): Domain => {
		// `ref` 放的是它指的識別欄位的值。
		const type = from?.type === 'ref' ? fieldValueType(from, world.lists) : from
		if (type?.type === 'boolean') return { values: [false, true], complete: true }
		if (type?.type === 'enum') return { values: type.values.map(({ id }) => compiledName(id)), complete: true }
		if (type && isNumeric(type)) return numeric(type, noun)
		// 值有限的文字不照名字處理（D564 (4)）；用不完的由走狀態的那一層給名字。
		if (type?.type === 'text') return finiteAt(nounPlace(world, noun)) ?? { values: [UNKNOWN_VALUE], complete: true }
		const element = type?.type === 'set' && typeof type.of === 'string' ? setElementType(type, world.universe, world.lists) : undefined
		if (element?.type === 'enum' && element.values.length <= 4) {
			const names = element.values.map(({ id }) => compiledName(id))
			return { values: Array.from({ length: 2 ** names.length }, (_, mask) => names.filter((__, at) => mask & (1 << at))), complete: true }
		}
		return { values: [UNKNOWN_VALUE], complete: true }
	}

	// ---- 名字 ----
	const links = linkNames(world, facts, relevant.nouns.keys(), initial)
	let anywhere: ReadonlySet<string> | undefined
	const plans = new Map<string, ReturnType<typeof planTexts>>()
	/** 連在一起的這一組文字，每一種寫法試哪些；算不出有幾個值的寫法不算。連好之後才問。 */
	const planOf = (root: string): ReturnType<typeof planTexts> => {
		if (!plans.has(root)) {
			const formats = new Map((members.get(root) ?? [root]).flatMap((key) => {
				const format = textFormat(world, (known.get(key) ?? nounPlace(world, key)).type)
				return format && format.supply !== 'unknown' ? [[format.key, format] as const] : []
			}))
			plans.set(root, planTexts([...formats.values()].sort((left, right) => left.key < right.key ? -1 : 1), spokenTexts()))
		}
		return plans.get(root)
	}
	/** 找字的時候不認得的寫法。 */
	const unclear: string[] = []
	/** 規格裡任何地方寫出來的字，和別的值有限、全部列得出來的文字的每一個值。後面那些現在多半用不到：會存進同一個地方的已經在同一組裡試了，寫法不同的比較整條沒有查完；留著，是為了那種比較以後只當成不知道時不會少試。 */
	const spokenTexts = (): ReadonlySet<string> => {
		if (!anywhere) {
			const small = new Map([...known.values()].flatMap((place) => {
				const format = textFormat(world, place.type)
				return format?.supply === 'runsOut' ? [[format.key, format] as const] : []
			}))
			const written = writtenAnywhere(world, claim, initial)
			unclear.push(...written.unclear)
			anywhere = new Set([...written.texts, ...[...small.values()].flatMap((format) => {
				const own = planTexts([format], new Set())?.finite.get(format.key)
				return own?.complete ? own.values : []
			})])
		}
		return anywhere
	}
	/** 值有限的文字試哪些；不是的是 undefined。 */
	const finiteAt = (place: Place): Readonly<{ values: readonly string[]; complete: boolean }> | undefined => {
		const format = textFormat(world, place.type)
		return format?.supply === 'runsOut' ? planOf(links.has(placeKey(place)) ? links.root(placeKey(place)) : placeKey(place))?.finite.get(format.key) : undefined
	}
	const { known, root, touch, join } = links
	const kindOf = (place: Place) => nameKind(world, place.type)
	const { counted, odd } = numericPlaces(world, facts, links)
	const given = new Set(facts.parts.flatMap(({ params, outcomes }) => [...params, ...outcomes.flatMap(({ outcome }) => (outcome.choices ?? []).map(choice => choice.noun))]))
	for (const noun of [...given, ...relevant.nouns.keys(), ...relevant.claim.named, ...relevant.subjects.keys()]) for (const place of placesIn(nounPlace(world, noun))) touch(place)
	const fresh = new Set(facts.parts.flatMap(({ outcomes }) => outcomes.flatMap(({ outcome }) => (outcome.choices ?? []).filter(choice => choice.fresh).map(choice => choice.noun))))
	const lookedAt = new Set(comparedPlaces(world, facts, known.values(), place => isIdentity(world, place)).flatMap(place => links.has(placeKey(place)) ? root(placeKey(place)) : []))
	const seenIn = (kinds: ReadonlySet<SpentKind>) => new Set([...kinds].filter(kind => [...fresh].some((noun) => {
		const place = nounPlace(world, noun)
		return kindOf(place) === kind && lookedAt.has(root(placeKey(place)))
	})))
	const related = relatedPlaces(world, claim)
	const spent = seenIn(relevant.spent)
	const sought = seenIn(relevant.sought)
	/** 挑的是哪幾個名詞時，{@link Values.sought} 看得出來。下面連起來之後就問不到了，先記下來。 */
	const soughtPicks = new Set([...fresh].filter((noun) => {
		const place = nounPlace(world, noun)
		const kind = kindOf(place)
		return kind !== undefined && sought.has(kind) && lookedAt.has(root(placeKey(place)))
	}))
	// 用不完的 `fresh` 不分哪一組，要避開的都一樣（17 §1.1）：挑不挑得到某一個看得出來時，會用掉文字的地方連在一起，才試得到剛好是同一個的時候。整數的編號不同種類之間當成不會重複，另外列成限定（D559）。
	if (sought.has('text')) {
		join([...known].filter(([, place]) => kindOf(place) === 'text' && (fresh.has(place.noun) || isIdentity(world, place) || creatorsOf(world, place.noun).length > 0)).map(([key]) => key))
		// 和這次的參數、同一個結果挑的其他值也要不同。沒有地方讀的隨便給一個就好；挑的值有限制時例外，剛好給了唯一合適的那一個就挑不到。
		for (const parts of facts.parts) for (const outcome of parts.outcomes) for (const { noun, fresh: isFresh } of outcome.outcome.choices ?? []) {
			if (!isFresh || kindOf(nounPlace(world, noun)) !== 'text') continue
			const read = givenRead(facts, relevant, parts)
			const beside = [...parts.params, ...(outcome.outcome.choices ?? []).map(choice => choice.noun)].filter(item => limited(outcome, noun) || read.has(item) || identifies(world, item))
			join([noun, ...beside.map(item => nounPlace(world, item)).filter(place => kindOf(place) === 'text').map(placeKey)])
		}
	}
	// 有關的名詞現在存著的也挑不到（D587 (13)）：連成一組，才試得到剛好相同的時候。連起來的比較可能在和主張無關的操作裡。
	for (const noun of fresh) if (relevant.pinned.has(noun) || sought.has(kindOf(nounPlace(world, noun)) ?? 'text')) join([noun, ...related(noun).filter(place => relevant.nouns.has(place.noun)).map(touch)])
	// 有關的小數不能併成一組。只會是寫出來的那幾個數時，直接看存著的是不是同一個；其他的（參數、`fixed`、別的名詞存進來的）要試到剛好一樣，整數照數字處理（D587 (13)）。
	const writtenAt = (place: Place): readonly Rational[] | undefined => {
		const data = world.noun(place.noun)!.data
		if (!Object.hasOwn(data, INITIAL_FIELD) || data[OUTSIDE_FIELD] !== undefined) return undefined
		const found = (facts.sources.get(placeKey(place)) ?? []).map(source => source.by === 'value' ? amountsOf(world, source.value, source.context.given) : undefined)
		if (found.some(amounts => amounts === undefined || amounts.open || amounts.many)) return undefined
		return [...valuesAt(initial(place.noun), place.fields).flatMap(value => numberOf(value) ?? []), ...found.flatMap(amounts => amounts!.found)]
	}
	/** 有關的小數裡換得成整數的值：要的可能剛好是那一個，`for` 和主張說的主體也要試（§5.1）。 */
	const wholes: (readonly [noun: string, values: readonly string[]])[] = []
	for (const noun of fresh) if (relevant.pinned.has(noun) || sought.has(kindOf(nounPlace(world, noun)) ?? 'text')) for (const place of related(noun)) {
		if (!relevant.nouns.has(place.noun) || !isDecimal(world, place.type)) continue
		const found = writtenAt(place)
		if (found === undefined) counted.add(noun)
		else wholes.push([noun, found.flatMap(value => wholeText(value) ?? [])])
	}
	// 連好了。
	const members = links.members()
	/** enum 的值在這裡是元素的名稱，換成傳輸值。 */
	const transported = enumTexts(world)
	const word: Values['word'] = (type, value) => {
		const kind = wordKind(world, type)
		if (kind === undefined || typeof value !== 'string') return undefined
		if (kind === 'text') return wordKey(kind, transported.get(value) ?? value)
		const number = numberOf(value)
		const text = number && wholeText(number)
		return text === undefined ? undefined : wordKey(kind, text)
	}
	/** 和 `fresh` 挑的不是同一組，照字面卻可能一樣的值（D587 (1)）：值有限的全部試進來，太多的整條沒有查完。都用不完的整數當成不會重複，另外列成限定（D559）。 */
	const extra = new Map<string, Set<string>>()
	const tooMany = new Set<string>()
	const literalsAt = (place: Place) => finiteAt(place)?.values ?? literalsIn(world, place.type)
	const beside = (noun: string, place: Place) => {
		const own = nounPlace(world, noun)
		const kind = kindOf(own)!
		if (wordKind(world, place.type) !== kind || (links.has(placeKey(place)) && root(placeKey(place)) === root(placeKey(own)))) return
		const found = literalsAt(place)
		if (found === 'many') tooMany.add(place.noun)
		else if (found !== 'endless') for (const value of found ?? []) extra.set(root(placeKey(own)), (extra.get(root(placeKey(own))) ?? new Set()).add(value))
	}
	for (const [noun, values] of wholes) {
		const at = root(placeKey(nounPlace(world, noun)))
		extra.set(at, new Set([...extra.get(at) ?? [], ...values]))
	}
	const identifying = [
		...[...relevant.nouns.keys()].flatMap(noun => ownerOf(world, noun).kind === 'none' ? [] : placesIn(nounPlace(world, noun)).filter(place => isIdentity(world, place))),
		...[...relevant.subjects.keys()].filter(noun => world.noun(noun) !== undefined && creatorsOf(world, noun).length > 0).map(noun => nounPlace(world, noun)),
		// 以前挑過的 enum 也要避開（§1.1），不一定還存在哪裡；整數的另外列成限定（D559）。
		...[...fresh].map(noun => nounPlace(world, noun)).filter(place => literalsAt(place) !== 'endless' && wordKind(world, place.type) === 'text'),
	]
	for (const parts of facts.parts) for (const outcome of parts.outcomes) for (const { noun, fresh: isFresh } of outcome.outcome.choices ?? []) {
		const kind = kindOf(nounPlace(world, noun))
		if (!isFresh || kind === undefined || !sought.has(kind)) continue
		const read = givenRead(facts, relevant, parts)
		for (const place of identifying) beside(noun, place)
		for (const item of new Set([...parts.params, ...(outcome.outcome.choices ?? []).map(choice => choice.noun)])) {
			if (item === noun) continue
			// 沒有地方讀的換一個就好；只有一個值時換不了。
			const place = nounPlace(world, item)
			if (limited(outcome, noun) || read.has(item) || identifies(world, item) || literalsAt(place)?.length === 1) beside(noun, place)
		}
	}
	const datedOf = new Map<SpentKind, ReadonlySet<string>>()
	/** 一開始的資料裡的這一種識別值，enum 的算文字（D587 (1)）：算以前挑過的。 */
	const dated = (kind: SpentKind): ReadonlySet<string> => {
		if (!datedOf.has(kind)) datedOf.set(kind, new Set(identitiesOf(world, kind).flatMap(place => valuesAt(initial(place.noun), place.fields).flatMap(value => word(place.type, value) ?? [])).map(wordText)))
		return datedOf.get(kind)!
	}
	let writtenIn: ReturnType<typeof writtenTexts> | undefined
	const barredOf = new Map<string, ReadonlySet<string>>()
	const barred = (noun: string): ReadonlySet<string> => {
		const kind = kindOf(nounPlace(world, noun))
		if (kind === undefined) return new Set()
		if (!barredOf.has(noun)) barredOf.set(noun, kind === 'integer' ? dated(kind) : new Set([...dated(kind), ...(writtenIn ??= writtenTexts(world, claim, initial))(noun)]))
		return barredOf.get(noun)!
	}

	const everyText = new Set([...members.values()].flatMap(keys => keys.flatMap(key => [...links.textsAt(key)])))
	for (const noun of fresh) for (const text of barred(noun)) everyText.add(text)
	if ([...known.values()].some(place => (textFormat(world, place.type)?.key ?? PLAIN_TEXT) !== PLAIN_TEXT)) for (const text of spokenTexts()) everyText.add(text)
	for (const own of extra.values()) for (const text of own) everyText.add(text)
	/** 有樣式的名字放在哪一類、是第幾個：不同組的也不重複，不看放在哪裡就認得。 */
	const placedTexts = new Map<string, Readonly<{ kind: NameKind; index: number }>>()
	const partial = new Set<string>()
	const uncounted: { place: Place; joined: boolean }[] = []
	/** 從列出來的字裡依序拿還沒有人用的。 */
	const listedKind = (texts: () => Generator<string>, fits: NameKind['fits']): NameKind => {
		const names: string[] = []
		let rest: Generator<string> | undefined
		const kind: NameKind = {
			generic: (at) => {
				rest ??= texts()
				while (names.length <= at) {
					const { value, done } = rest.next()
					if (done) throw new Error('Ran out of texts that were counted as endless')
					if (value === '' || everyText.has(value) || placedTexts.has(value) || /^n\d+x*_/.test(value)) continue
					placedTexts.set(value, { kind, index: names.length })
					names.push(value)
				}
				return names[at]!
			},
			indexOf: (value) => {
				const found = typeof value === 'string' ? placedTexts.get(value) : undefined
				return found?.kind === kind ? found.index : undefined
			},
			fits,
		}
		return kind
	}
	const formatsOf = new Map<string, TextFormat | undefined>()
	/** 走每一步都會問，記著。 */
	const formatAt = (noun: string): TextFormat | undefined => {
		if (!formatsOf.has(noun)) formatsOf.set(noun, textFormat(world, world.noun(noun)?.type))
		return formatsOf.get(noun)
	}
	const groups: NameGroup[] = []
	const groupAt = new Map<string, NameGroup>()
	const unsupported = new Set([...odd, ...tooMany])
	/** 互相存入的整數上下限不同時，放得進一個、放不進另一個的，每一種各一個（17 §1.5）：準備的名字每一個都放得下，只試那些看不到不合型別的那一次。 */
	const narrower = (types: readonly (StoredFieldType | StoredNounType | undefined)[]): readonly string[] => (['min', 'max'] as const).flatMap((side) => {
		const ends = types.map(type => isNumeric(type) ? boundsOf(type)[side] : undefined)
		const by = whole(side === 'min' ? -1 : 1)
		return [...new Map(ends.flatMap(end => end ? [[`${end.top}`, end] as const] : [])).values()].flatMap((end) => {
			let value = plus(end, by)
			// 一定挑不到的換下一個。
			while (dated('integer').has(wholeText(value)!)) value = plus(value, by)
			const inside = ends.some(other => other === undefined || order(value, other) === 0 || order(value, other) === (side === 'min' ? 1 : -1))
			return inside ? [wholeText(value)!] : []
		})
	})
	for (const keys of members.values()) {
		const places = keys.map(key => known.get(key)!)
		const types = places.map(place => scalarAt(world, place.type))
		const integers = types.some(type => type?.type === 'integer')
		if (integers) {
			const identifying = places.some(place => fresh.has(place.noun) || identifies(world, place.noun) || isIdentity(world, place))
			// 一個有下限、一個有上限也算：準備的名字要每一個都放得下。
			const bounded = ['min', 'max'].every(side => types.some(type => type?.type === 'integer' && type[side as 'min' | 'max'] !== undefined))
			if (!identifying || bounded || keys.some(key => counted.has(key))) continue
		}
		const formats = integers ? [] : places.map(place => textFormat(world, place.type)!)
		for (const [at, { supply }] of formats.entries()) if (supply === 'unknown') uncounted.push({ place: places[at]!, joined: keys.length > 1 })
		const named = keys.filter((_, at) => integers || !['runsOut', 'unknown'].includes(formats[at]!.supply))
		const plan = integers ? undefined : planOf(root(keys[0]!))
		if (!integers) {
			if (!plan) for (const place of places) unsupported.add(place.noun)
			for (const [at, place] of places.entries()) if (place.fields.length === 0 && plan?.partial.has(formats[at]!.key)) partial.add(place.noun)
			if (!plan || named.length === 0) continue
		}
		const reserved = [...new Set([...integers ? narrower(types) : [], ...plan?.tried ?? [],...keys.flatMap(key => [...links.textsAt(key)]), ...extra.get(root(keys[0]!)) ?? []])].sort()
		const own = sought.has(integers ? 'integer' : 'text') ? places.filter(place => place.fields.length === 0 && fresh.has(place.noun)).map(place => place.noun).sort() : []
		const classes = new Map<string, string[]>()
		for (const value of [...new Set(own.flatMap(noun => [...barred(noun)]))].sort()) if (!reserved.includes(value)) {
			// 放得進的型別不同的，不能互相對調。多一層保險：`namesFor` 和 `groups` 挑代表時還會照要放的名詞再看一次放不放得進。
			const by = [...own.filter(noun => barred(noun).has(value)), ...new Map(formats.map(format => [format.key, format])).values().map(format => String(fitsText(format, value)))].join()
			classes.set(by, [...classes.get(by) ?? [], value])
		}
		const index = groups.length + 1
		const taken = new Set(reserved)
		// 整數的名字從寫出來的每一個數之外開始；只寫了上限的往下找。
		const downward = types.some(type => type?.type === 'integer' && type.max !== undefined)
		const edges = types.flatMap(type => type?.type === 'integer' ? [type.min, type.max] : []).flatMap(item => numberOf(item) ?? [])
		if (integers) for (const value of dated('integer')) edges.push(...[numberOf(value)].flatMap(item => item ?? []))
		const far = (downward ? smallest([...numbers, ...edges])! : largest([...numbers, ...edges])!)
		const base = far.top / far.bottom + (downward ? -1000n : 1000n) * BigInt(index)
		// 不和寫出來的任何一個文字撞到，不管是哪一組的：文字的名字不看放在哪裡就認得。
		const prefix = Array.from({ length: everyText.size + 1 }, (_, at) => `n${index}${'x'.repeat(at)}_`).find(item => ![...everyText].some(text => text.startsWith(item)))!
		const plain = new Set(formats.map(({ key }) => key)).size === 1 && formats[0]!.pattern === undefined && (formats[0]!.maxLength ?? PLAIN) >= PLAIN
		const group: NameGroup = {
			index,
			reserved,
			barred: [...classes.values()],
			stored: places.filter(place => ownerOf(world, place.noun).kind !== 'none' && relevant.nouns.has(place.noun)),
			integers,
			kinds: integers
				? [{
						generic: at => String(downward ? base - BigInt(at) : base + BigInt(at)),
						indexOf: (value) => {
							if (typeof value !== 'string' || taken.has(value) || !/^-?\d+$/.test(value)) return undefined
							const at = downward ? base - BigInt(value) : BigInt(value) - base
							return at >= 0n && at < 1000n ? Number(at) : undefined
						},
						fits: () => true,
					}]
				: plain
					? [{ generic: at => `${prefix}${at}`, indexOf: value => typeof value === 'string' && !taken.has(value) && value.startsWith(prefix) ? Number(value.slice(prefix.length)) : undefined, fits: () => true }]
					: plan!.endless.map(({ formats: own, texts }) => listedKind(texts, noun => own.has(formatAt(noun)!.key))),
			newAt: (noun, at) => group.kinds.filter(kind => kind.fits(noun)).map(kind => kind.generic(at)),
		}
		groups.push(group)
		for (const key of named) groupAt.set(key, group)
	}
	const group: Values['group'] = place => groupAt.get(typeof place === 'string' ? place : placeKey(place))

	const clashes: Values['clashes'] = (place, own) => {
		if (group(place) === own || wordKind(world, place.type) !== (own.integers ? 'integer' : 'text')) return false
		const format = textFormat(world, place.type)
		if (format && ['runsOut', 'unknown'].includes(format.supply)) return own.reserved.some(value => fitsText(format, value))
		const found = literalsIn(world, place.type)
		return Array.isArray(found) && found.some(value => own.reserved.includes(value))
	}

	const placesOf = new Map<string, NamePlaces | undefined>()
	const numberedAt = (place: Place): NamePlaces | undefined => {
		const { type } = place
		if (type?.type === 'list' || type?.type === 'record') {
			const fields = new Map(type.fields.flatMap((field) => {
				const own = numberedAt({ noun: place.noun, fields: [...place.fields, field.id], type: field.type })
				return own ? [[compiledName(field.id), own] as const] : []
			}))
			return fields.size > 0 ? { fields } : undefined
		}
		const own = group(place)
		return own?.integers ? { group: own } : undefined
	}
	const numbered: Values['numbered'] = (noun) => {
		if (!placesOf.has(noun)) placesOf.set(noun, groups.some(item => item.integers) ? numberedAt(nounPlace(world, noun)) : undefined)
		return placesOf.get(noun)
	}

	const fits: Values['fits'] = (noun, item) => {
		const own = formatAt(noun)
		if (own) return fitsText(own, item)
		const type = fieldValueType(world.noun(noun)?.type as StoredFieldType | undefined, world.lists)
		const { min, max } = isNumeric(type) ? boundsOf(type) : { min: undefined, max: undefined }
		const value = numberOf(item)
		return value === undefined || ((min === undefined || order(min, value) <= 0) && (max === undefined || order(value, max) <= 0))
	}
	const written: Values['written'] = noun => (group(noun)?.reserved ?? []).filter(item => fits(noun, item))

	// ---- 只和不會變的數比 ----
	const settled = (operation: string, noun: string): boolean => {
		const type = world.noun(noun)?.type
		if (!type || !['integer', 'decimal', 'money'].includes(type.type) || identifies(world, noun) || group(noun)) return false
		if ([...fresh].some(item => root(touch(nounPlace(world, item)) ?? '') === root(touch(nounPlace(world, noun)) ?? '-'))) return false
		if (facts.comparisons.some(({ args }) => args.some(arg => isRecord(arg) && arg.with === noun && arg.operation === operation))) return false
		const own = (node: unknown) => isRecord(node) && node.noun === noun && node.follow === undefined
		const fixed = (node: unknown) => isRecord(node) && (isRecord(node.literal) || (typeof node.noun === 'string' && constant(node.noun) !== undefined))
		return facts.bodies.filter(({ context }) => context.operation === operation && context.given.has(noun)).every(({ value, items }) => {
			const allowed = new Set<unknown>()
			let only = true
			visit(world, value, items, (node) => {
				const args = Array.isArray(node.args) ? node.args.flat() as readonly unknown[] : []
				if (node.op === 'isPresent' || (['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in'].includes(String(node.op)) && args.every(item => own(item) || fixed(item)))) for (const item of args) allowed.add(item)
				if (own(node) && !allowed.has(node)) only = false
				if (node.list === noun) only = false
			})
			return only
		})
	}

	// ---- 自己加減的數 ----
	const extremes = (keys: Iterable<string>): readonly Rational[] => [...keys].flatMap((key) => {
		const place = facts.places.get(key) ?? nounPlace(world, key)
		if (place.fields.length > 0 || !isNumeric(place.type)) return []
		return domain(place.noun).values.flatMap(value => numberOf(value) ?? [])
	})
	const edges = new Map<string, Set<string>>()
	const calculates = new Set<string>()
	for (const [key, sources] of facts.sources) for (const source of sources) {
		if (source.by === 'places' && source.computed) calculates.add(key)
		for (const { place, arithmetic } of partParents(facts, storedPart(world, source), source.context)) {
			if (isGiven(source, place)) continue
			edges.set(key, (edges.get(key) ?? new Set()).add(placeKey(place)))
			if (arithmetic) calculates.add(key)
		}
	}
	const reaches = (from: string): ReadonlySet<string> => {
		const found = new Set<string>()
		const queue = [from]
		for (let key = queue.pop(); key !== undefined; key = queue.pop()) for (const next of edges.get(key) ?? []) if (!found.has(next)) {
			found.add(next)
			queue.push(next)
		}
		return found
	}
	const upstream = new Map([...edges.keys()].map(key => [key, reaches(key)]))
	/** 在一個有算術的圈裡：會一直變大或變小。 */
	const growing = [...edges.keys()].filter(key => upstream.get(key)!.has(key) && [key, ...upstream.get(key)!].some(item => calculates.has(item) && upstream.get(item)?.has(key)))
	const everywhere = [...numbers, ...facts.parts.flatMap(({ params }) => extremes(params))]
	const range = (key: string) => {
		const [plainKey] = key.split('@')
		const own = plainKey!.startsWith(OUTPUT) ? outputNumbers(plainKey!.slice(OUTPUT.length)) : extremes([plainKey!])
		const all = own.length > 0 ? own : everywhere
		return { min: smallest(all), max: largest(all) }
	}
	const bounds = new Map<string, Bound>()
	for (const key of growing) {
		const place = facts.places.get(key)!
		if (!isNumeric(place.type)) continue
		let up: Rational | undefined = ZERO
		let down: Rational | undefined = ZERO
		const direct: Rational[] = []
		for (const source of facts.sources.get(key)!) {
			if (source.by === 'places') {
				up = down = undefined
				continue
			}
			for (const branch of branches(source.value)) {
				const found = linearOf(branch, leafOf(source.items, source.context))
				const own = found && [...found.terms].find(([term]) => term.split('@')[0] === key)
				if (!found) {
					const reads = facts.parents(branch, source.items, source.context)
					if (reads.some(item => placeKey(item.place) === key)) up = down = undefined
					continue
				}
				const rest = own ? { constant: found.constant, terms: new Map([...found.terms].filter(([term]) => term !== own[0])) } : found
				const { min, max } = spanOf(rest, range)
				if (!own) {
					direct.push(...[min, max].flatMap(item => item ?? []))
					continue
				}
				if (order(own[1], whole(1)) !== 0 || !min || !max) up = down = undefined
				else {
					if (up && order(max, up) > 0) up = max
					if (down && order(minus(min), down) > 0) down = minus(min)
				}
			}
		}
		/** 和它比的數：存進別的地方再比的也算。 */
		const flows = new Set([key, ...[...upstream].filter(([, from]) => from.has(key)).map(([item]) => item)])
		const against: Rational[] = []
		for (const comparison of facts.comparisons) {
			const reads = readPlaces(world, facts, comparison.args, comparison.items, comparison.context)
			if (!reads.some(item => flows.has(placeKey(item)))) continue
			const found = linear(comparison)
			if (found) for (const by of found.terms.values()) against.push(over(minus(found.constant), by), over(found.constant, by))
			visitThrough(world, comparison.args, comparison.items, comparison.context.given, 'value', (node, own) => void (isRecord(node.literal) && against.push(...fixedValues(world, node, own, comparison.context.given).flatMap(item => numberOf(item.value) ?? []))))
			visitThrough(world, comparison.args, comparison.items, comparison.context.given, 'value', (node) => {
				const to = referenceOf(world, node, comparison.context.given)
				if (to?.kind === 'output') against.push(...outputNumbers(to.target))
			})
			against.push(...reads.filter(item => comparison.context.given.has(item.noun) || world.noun(item.noun)?.data[OUTSIDE_FIELD] !== undefined || !flows.has(placeKey(item))).flatMap(item => growing.includes(placeKey(item)) ? [] : extremes([item.noun])))
		}
		for (const { source, numbers: cells, context } of facts.columns) if (readPlaces(world, facts, source, undefined, context).some(item => flows.has(placeKey(item)))) against.push(...cells.map(cell => numberOf(cell)!))
		const start = startNumbers(world, place, initial(place.noun), () => extremes([key]))
		const [plusBy, minusBy] = [up ?? largest(everywhere)!, down ?? largest(everywhere.map(minus))!]
		const max = largest([plus(largest([ZERO, ...against, ...start])!, times(plusBy, whole(2))), ...direct.map(item => plus(item, plusBy))])!
		const min = smallest([plus(smallest([ZERO, ...against, ...start])!, times(minusBy, whole(-2))), ...direct.map(item => plus(item, minus(minusBy)))])!
		bounds.set(key, { min, max, up, down, place, type: boundsOf(place.type) })
	}
	const apart = apartNumbers(world, facts, relevant, claim, {
		links,
		fresh,
		written: (noun) => {
			const keys = members.get(root(noun)) ?? []
			return keys.some(key => links.uncertain.has(key)) ? 'many' : [...new Set([...keys.flatMap(key => [...links.textsAt(key)]), ...extra.get(root(noun)) ?? []])].filter(item => fits(noun, item))
		},
		start: initial,
		initial: (place) => {
			const start = initial(place.noun)
			return start === undefined ? undefined : valuesAt(start, place.fields).flatMap(value => typeof value === 'string' ? [value] : [])
		},
		identities: identitiesOf(world, 'integer'),
		sought: noun => soughtPicks.has(noun),
	})
	const poolAt = poolsOf(world, fresh)
	const pool: Values['pool'] = place => poolAt(typeof place === 'string' ? nounPlace(world, place) : place)
	const spentKey: Values['spentKey'] = (type, value) => typeof value === 'boolean' ? `boolean ${value}` : word(type?.type === 'set' ? setElementType(type, world.universe, world.lists) as StoredFieldType | undefined : type, value)
	const everyKey: Values['everyKey'] = (noun) => {
		const { values: every, complete } = domain(noun)
		return complete && !every.includes(UNKNOWN_VALUE) ? every.flatMap(value => spentKey(world.noun(noun)?.type, value) ?? []) : undefined
	}
	const tried: Values['tried'] = noun => group(noun) ? !partial.has(noun) : domain(noun).complete
	return { derived, tried, uncounted, unclear, pool, spentKey, everyKey, apart, soughtPicks, spent, sought, barred, word, clashes, related, fits, domain, group, groups, numbered, written, constant, initial, bounds, linear, settled, unsupported: [...unsupported].sort() }
}

const isGiven = (source: Source, place: Place): boolean => source.context.given.has(place.noun) && place.fields.length === 0

/** `if` 的每一支各自是一種改法。 */
function branches(value: unknown): readonly unknown[] {
	return isRecord(value) && value.op === 'if' ? [...branches(value.then), ...branches(value.else)] : [value]
}

/** 一個型別裡每一個不再有欄位的地方。 */
export function placesIn(place: Place): readonly Place[] {
	const { type } = place
	return type?.type === 'list' || type?.type === 'record' ? type.fields.flatMap(field => placesIn({ noun: place.noun, fields: [...place.fields, field.id], type: field.type })) : [place]
}

/** 一個地方現在的每一個值。 */
export function valuesAt(value: unknown, fields: readonly string[]): readonly unknown[] {
	if (value === undefined || value === null) return []
	if (value === UNKNOWN_VALUE) return [UNKNOWN_VALUE]
	if (Array.isArray(value)) return fields.length === 0 ? value : value.flatMap(row => valuesAt(row, fields))
	const [first, ...rest] = fields
	if (first === undefined) return [value]
	return isRecord(value) ? valuesAt(value[compiledName(first)], rest) : [UNKNOWN_VALUE]
}

/** 每一份清單的識別值放在哪裡，不管和主張有沒有關係（17 §1.1）；給了 `kind` 時只要照字面是這一種的。 */
export const identitiesOf = (world: ExpressionWorld, kind?: SpentKind): readonly Place[] => world.nouns().flatMap(({ id, deleted }) => deleted || ownerOf(world, id).kind === 'none' ? [] : placesIn(nounPlace(world, id)).filter(place => isIdentity(world, place) && (kind === undefined || wordKind(world, place.type) === kind)))

/** 值不多的數，每一個的寫法；太多或沒有上下限時是 undefined。 */
function everyNumber(type: NumericType): readonly string[] | undefined {
	const { min, max } = boundsOf(type)
	const step = stepOf(type)
	if (!min || !max || order(plus(min, times(step, whole(SMALL - 1n))), max) < 0) return undefined
	const values: string[] = []
	for (let at = min; order(at, max) <= 0; at = plus(at, step)) values.push(writeNumber(type, at)!)
	return values
}

function startNumbers(world: ExpressionWorld, place: Place, initial: unknown, guessed: () => readonly Rational[]): readonly Rational[] {
	return initial === undefined ? place.fields.length > 0 ? [] : guessed() : valuesAt(initial, place.fields).flatMap(value => numberOf(value) ?? [])
}

/** {@link Values.word} 的寫法，和裡面的字。 */
export const wordKey = (kind: SpentKind, text: string): string => `${kind} ${text}`
const wordText = (key: string): string => key.slice(key.indexOf(' ') + 1)

/** 一個純量型別照字面有哪些值，數字只看整數；太多個是 `many`，用不完的是 `endless`，不是純量的是 undefined。 */
function literalsIn(world: ExpressionWorld, from: StoredNounType | StoredFieldType | undefined): readonly string[] | 'many' | 'endless' | undefined {
	const type = fieldValueType(from as StoredFieldType | undefined, world.lists) as StoredFieldType | undefined
	if (type?.type === 'enum') return type.values.map(({ value }) => value)
	if (type?.type === 'text') return 'endless'
	if (type?.type !== 'integer' && type?.type !== 'decimal') return undefined
	const { min, max } = boundsOf(type)
	return everyNumber(type)?.flatMap(value => wholeText(numberOf(value)!) ?? []) ?? (min && max ? 'many' : 'endless')
}

/** enum 的值在這裡的名稱 → 傳輸值。 */
export function enumTexts(world: ExpressionWorld): ReadonlyMap<string, string> {
	const found = new Map<string, string>()
	const note = (type: StoredNounType | StoredFieldType | undefined): void => {
		if (type?.type === 'enum') for (const { id, value } of type.values) found.set(compiledName(id), value)
		else if (type?.type === 'list' || type?.type === 'record') for (const field of type.fields) note(field.type)
	}
	for (const { type } of world.nouns()) note(type)
	return found
}

export const isIdentity = (world: ExpressionWorld, place: Place): boolean => {
	let type = world.noun(place.noun)?.type as StoredFieldType | undefined
	let found = false
	for (const id of place.fields) {
		if (type?.type !== 'list' && type?.type !== 'record') return false
		found = type.type === 'list' && type.identity === id
		type = type.fields.find(field => field.id === id)?.type
	}
	return found
}
