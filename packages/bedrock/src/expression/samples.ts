// 一份定義的合法輸入（W-03b3、D347 第 1 點）：抽樣檢查的樣本，和證明的核對（proof.ts）用的輸入。
//
// 樣本的順序：
// 1. 角落：每個名詞都取下界或上界，list 是空的、一筆或取到上限。
// 2. 一次只動一個位置：其他名詞留在下界、list 只有一筆，一個純量名詞或一個欄位輪流取它的候選值。候選值是範圍的兩端、
//    0、呼叫端另外給的門檻和定義裡的每個數值常數（比較的門檻、宣告的範圍），各取格點上的本身和兩側；幣別和單位跟這個
//    位置相同的常數排在前面。定義用到樣式或 `foldCase` 時，text 輪流取樣式的邊界和只差大小寫的字面值（D497）。這一段最多用一半的預算。
// 3. 隨機：每個數值一半的機會取候選值，其餘取靠近 0 的小值或整個範圍裡的值；純量的 enum 和 boolean 輪流取每個值。`collect` 排序的清單常常有並列的。
// duration、instant 照數值（秒數）產生，寫成 ISO 8601（D465）。text 從定義裡的 text 字面值和幾個不同的短字串裡取（D467 (1)）；定義用到
// 樣式時加上由每個樣式反過來產生的符合和不符合的文字，用到 `foldCase` 時加上只差大小寫的文字，型別有 `pattern` 時只留符合的（D497）。
// 集合是 enum 值的任意子集合（D466）。
//
// 前提很少成立的主張另外從前提成立的輸入出發，每次只改幾個地方（{@link nearby}）。
import type { CompiledExpression } from './definition'
import type { TextUse } from './linear-text'
import type { TimeKind } from './time'
import type { ExpressionInputs, ExpressionInputScalar, ExpressionInputValue, ExpressionOptional, ExpressionScalarType, ExpressionWithin } from './types'
import { canonicalDecimal, ceilUnits, floorUnits, fromUnits, toUnits } from '../core/lattice'
import { longTexts, textUseOf } from './linear-text'
import { fieldScalar, identityOf, itemLimit, listFormulaOf, listType, OWNER } from './lists'
import { limitedMatcher, patternTexts } from './pattern'
import { rangesOf } from './ranges'
import { onlyIfOf } from './records'
import { NUMBER } from './shape'
import { caseVariants, compareText, textLength } from './text'
import { latticeOf, numericBound, secondsOf, shownNumber, timeOf } from './time'

/** 一個純量位置：數值用格點上的整數（值乘上 10^scale）表示，duration、instant 是秒數（`time`）。 */
export type Slot = GivenSlot & {
	/** 可以沒有值（D498 (1)）：值是 null。 */
	readonly optional?: true
	/** 受外層的 `record` 限制的欄位（types.ts 的 {@link ExpressionWithin}）：這個位置沒有值時，它也沒有值。必填的不列 `optional`。 */
	readonly within?: string
	/** 有 `onlyIf` 的欄位（D498 (3)）：`key` 這個位置是這幾個值時一定有值，其他時候一定沒有。不列 `optional`。 */
	readonly onlyIf?: { readonly key: string, readonly values: readonly string[] }
}
type GivenSlot
	= | { readonly kind: 'number', readonly scale: number, readonly min?: bigint, readonly max?: bigint, readonly pool: readonly bigint[], readonly time?: TimeKind }
		| { readonly kind: 'boolean' }
		| { readonly kind: 'enum', readonly values: readonly string[] }
		/** text 從 `pool` 裡取；`first` 是「一次只動一個位置」時依序試的（定義用到樣式、`foldCase` 或先後時才有，D497）。`accepts` 也是那時才有：型別收不收 `pool` 以外的文字（{@link varied}）。 */
		| { readonly kind: 'text', readonly pool: readonly string[], readonly first: readonly string[], readonly accepts?: (text: string) => boolean }
		/** 集合是 `values` 的子集合，照 `values` 的順序。 */
		| { readonly kind: 'set', readonly values: readonly string[] }
/**
 * list：`identity` 是識別欄位，`refs` 是每個 ref 欄位指到的 list（D467 (2)）。`owner` 是每一筆裡面的清單接成的一份（types.ts 的 {@link ExpressionPool}）：外面那一層的 list、
 * 和那一筆說有沒有給的欄位；這時每一筆多一個 `#owner`，`cap` 和 `identity` 是每一份各自的。`sorted` 是 `collect` 排序時讀的欄位，由外層的排序到內層。
 */
export interface ListSlot { readonly kind: 'list', readonly fields: readonly (readonly [string, Slot])[], readonly cap: number, readonly identity?: string, readonly refs: readonly (readonly [string, string])[], readonly owner?: { readonly list: string, readonly mark: string }, readonly sorted?: readonly string[] }
/** 一個位置的值；null 是沒有值。 */
export type Cell = bigint | boolean | string | readonly string[] | null
export type Row = Readonly<Record<string, Cell>>
export type Sample = ReadonlyMap<string, Cell | readonly Row[]>
type Matcher = ReturnType<typeof limitedMatcher>
export type Space = readonly (readonly [string, Slot | ListSlot])[]

/** 產生的 list 最多幾筆；`maxItems` 或求值的 `maxListItems` 比它小時取到比較小的那個。 */
const LIST_CAP = 32
/** list 沒有 `maxItems` 時最多產生幾筆。 */
const OPEN_LIST_CAP = 8
/** 接成一份的清單合起來最多產生幾筆。 */
const POOL_CAP = 64
/** 輪流取值的 enum 和 boolean 組合數超過這個數之後，後面的名詞改成隨機取。 */
const CYCLE_LIMIT = 64
const MASK = (1n << 64n) - 1n
/** 挑 text 的候選值時最多比對幾步；用完之後沒比過的不當候選。 */
const MAX_POOL_STEPS = 2_000_000

/** 決定性的亂數：種子字串做 FNV-1a 雜湊，再用 64 位元的線性同餘產生器，每次取高 32 位元。 */
export function generator(seed: string) {
	let state = 0xCBF29CE484222325n
	for (const char of seed)
		state = ((state ^ BigInt(char.codePointAt(0)!)) * 0x100000001B3n) & MASK
	const next = (): bigint => {
		state = (state * 6364136223846793005n + 1442695040888963407n) & MASK
		return state >> 32n
	}
	/** 0 到 `bound - 1` 的整數。 */
	const below = (bound: bigint): bigint => {
		let value = next()
		for (let range = 1n << 32n; range < bound; range <<= 32n)
			value = (value << 32n) | next()
		return value % bound
	}
	return { below, int: (bound: number): number => Number(below(BigInt(bound))) }
}
type Random = ReturnType<typeof generator>

/** 物件的 key 排序之後的 JSON：內容相同的定義得到相同的字串。 */
export function stable(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stable)
			.join(',')}]`
	}
	if (typeof value !== 'object' || value === null)
		return JSON.stringify(value)
	return `{${Object.keys(value)
		.sort()
		.map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
		.join(',')}}`
}

/** 一個門檻：`kind` 是它的幣別和單位，和位置的幣別、單位相同的門檻排在前面。 */
interface Threshold { readonly value: string, readonly kind: string }

function kindOf(type: { readonly type?: unknown, readonly currency?: unknown, readonly unit?: unknown }): string {
	const time = type.type === 'duration' || type.type === 'instant' ? [type.type] : []
	return JSON.stringify([type.currency ?? null, type.unit ?? null, ...time])
}

/** 定義裡出現的數值：數值字面值的 `value` 和數值型別的 `min`、`max`（duration、instant 換成秒數）。 */
function numbersIn(value: unknown, into: Threshold[]): void {
	if (typeof value !== 'object' || value === null)
		return
	const node = value as Record<string, unknown>
	if (node.type === 'integer' || node.type === 'decimal' || node.type === 'money' || node.type === 'duration' || node.type === 'instant') {
		for (const key of ['value', 'min', 'max']) {
			const item = node[key]
			const seconds = typeof item === 'string' ? secondsOf(timeOf(node as { type: string }), item) : undefined
			if (seconds !== undefined && NUMBER.test(seconds))
				into.push({ value: seconds, kind: kindOf(node) })
		}
	}
	for (const item of Object.values(node))
		numbersIn(item, into)
}

/** 定義裡出現的 text 字面值（呼叫端排序）。 */
function textsIn(value: unknown, into: Set<string>): Set<string> {
	if (typeof value !== 'object' || value === null)
		return into
	const node = value as Record<string, unknown>
	if (node.type === 'text' && typeof node.value === 'string')
		into.add(node.value)
	for (const item of Object.values(node))
		textsIn(item, into)
	return into
}

/** text 的候選值除了字面值，另外加幾個不同的短字串，讓兩個 text 可以不相等。 */
const OTHER_TEXTS = 3

const literals = new WeakMap<CompiledExpression, { readonly numbers: readonly Threshold[], readonly texts: readonly string[], readonly use: TextUse | undefined, readonly sorted: ReturnType<typeof sortedFields> }>()

function ascending(a: bigint, b: bigint): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 定義用到樣式、`foldCase` 或文字的先後，或有公式可能超過 `maxLength` 時 text 的候選值（D497）：原本的 `pool`，加上樣式產生的文字、只差大小寫的文字和緊接在每個字面值前後的文字。型別有
 * `pattern` 時只留符合的，由短到長，至少 `wanted` 個不同的（樣式湊得出來時）。
 */
function textPool(type: Extract<ExpressionScalarType, { type: 'text' }>, pool: readonly string[], use: TextUse, wanted: number, matches: Matcher): readonly string[] {
	const patterned = use.patterns.flatMap((pattern) => {
		const { matching, failing } = patternTexts(pattern, pattern === type.pattern ? Math.max(12, wanted) : undefined)
		return [...matching, ...failing]
	})
	const ordered = use.ordered ? ['', ...pool.flatMap(text => [`${text} `, `${text}~`])] : []
	const all = [...pool, ...patterned, ...ordered, ...longTexts(use.lengths, ['a'], use.letters)]
	const cased = use.letters.length > 0 ? ['b', 'Ab', ...all].flatMap(caseVariants) : []
	const found = [...new Set([...all, ...cased])]
	if (type.pattern === undefined)
		return found
	// 由型別自己的樣式產生的一定符合，不用再比，步數用完時也至少有這些。
	const own = new Set(patternTexts(type.pattern, Math.max(12, wanted)).matching)
	const matching = found.filter(text => own.has(text) || matches(type.pattern!, text))
	return matching.sort((a, b) => textLength(a) - textLength(b) || compareText(a, b))
}

/**
 * 「一次只動一個位置」時一定會試的文字（D497）：每個樣式的重複次數剛好在上下限和差一次的，再來是只差大小寫的字面值，和長度剛好在公式的 `maxLength` 兩側的。這些是樣式、`foldCase` 和長度寫錯
 * 時分得出來的輸入，只靠隨機不一定抽得到。
 */
function firstTexts(type: Extract<ExpressionScalarType, { type: 'text' }>, literals: readonly string[], use: TextUse, matches: Matcher): readonly string[] {
	const found = new Set([
		...use.patterns.flatMap(pattern => patternTexts(pattern).bounds),
		...(use.letters.length > 0 ? literals.flatMap(caseVariants) : []),
		...longTexts(use.lengths, ['a'], use.letters),
	])
	return [...found].filter(text => type.pattern === undefined || matches(type.pattern, text))
}

/**
 * 一個位置的候選值，依序是：範圍的兩端和 0、呼叫端給的門檻、定義裡幣別和單位相同的數值、定義裡其他的數值；每一個都取
 * 格點上的本身和兩側，留下範圍裡的。
 */
function slotOf(type: ExpressionScalarType, declared: ExpressionOptional & ExpressionWithin, ...rest: SlotOptions): Slot {
	const slot = givenSlot(type, ...rest)
	const { optional, within, tied } = declared
	const onlyIf = onlyIfOf(declared)
	return optional || within !== undefined ? { ...slot, ...(optional && !tied && !onlyIf ? { optional } : {}), ...(within === undefined ? {} : { within }), ...(onlyIf ? { onlyIf } : {}) } : slot
}

type SlotOptions = [thresholds: readonly Threshold[], texts: readonly string[], extra: readonly string[], use: TextUse | undefined, matches: Matcher, otherTexts?: number]
function givenSlot(type: ExpressionScalarType, ...[thresholds, texts, extra, use, matches, otherTexts = OTHER_TEXTS]: SlotOptions): GivenSlot {
	if (type.type === 'boolean')
		return { kind: 'boolean' }
	if (type.type === 'enum' || type.type === 'set')
		return { kind: type.type, values: type.values }
	if (type.type === 'text') {
		const others: string[] = []
		for (let candidate = 0; others.length < otherTexts; candidate++) {
			if (!texts.includes(candidate.toString(36)))
				others.push(candidate.toString(36))
		}
		const pool = [...others, ...texts]
		const fits = (text: string): boolean => type.maxLength === undefined || [...text].length <= type.maxLength
		return { kind: 'text', pool: (use ? textPool(type, pool, use, otherTexts, matches) : pool).filter(fits), first: use
			? firstTexts(type, texts, use, matches)
					.filter(fits)
			: [], ...(use ? { accepts: (text: string): boolean => fits(text) && (type.pattern === undefined || matches(type.pattern, text) === true) } : {}) }
	}
	const scale = latticeOf(type)
	const time = timeOf(type)
	const low = numericBound(type, 'min')
	const high = numericBound(type, 'max')
	const min = low === undefined ? undefined : ceilUnits(low, scale)
	const max = high === undefined ? undefined : floorUnits(high, scale)
	const pool = new Set<bigint>()
	const near = (units: readonly bigint[]): void => {
		for (const unit of [...units].sort(ascending)) {
			for (const candidate of [unit - 1n, unit, unit + 1n]) {
				if ((min === undefined || candidate >= min) && (max === undefined || candidate <= max))
					pool.add(candidate)
			}
		}
	}
	// 門檻不在格點上時，floor 和 floor + 1 就是它的兩側。
	const floors = (values: readonly string[]): bigint[] => values.map(value => floorUnits(value, scale))
	const own = kindOf(type)
	near([...(min === undefined ? [] : [min]), ...(max === undefined ? [] : [max]), 0n])
	near(floors(extra))
	near(floors(thresholds.filter(item => item.kind === own)
		.map(item => item.value)))
	near(floors(thresholds.map(item => item.value)))
	return { kind: 'number', scale, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }), pool: [...pool], ...(time ? { time } : {}) }
}

/** 每份清單被 `collect` 排序時讀的欄位，照出現的順序；排的是清單公式時，是它的每個來源裡算出那個欄位的欄位。 */
function sortedFields(definition: CompiledExpression['definition'], value: unknown, into: Map<string, Set<string>>): ReadonlyMap<string, ReadonlySet<string>> {
	if (typeof value !== 'object' || value === null)
		return into
	const { op, list, orderBy } = value as { op?: unknown, list?: unknown, orderBy?: readonly { by: unknown }[] }
	if (op === 'collect' && typeof list === 'string') {
		const read = (item: unknown, from: string): void => {
			if (typeof item !== 'object' || item === null)
				return
			const { field } = item as { field?: unknown }
			const formula = listFormulaOf(definition, from)
			if (typeof field === 'string') {
				if (!formula)
					into.set(from, (into.get(from) ?? new Set()).add(field))
				else
					formula.parts.forEach(({ cells, source }) => Object.hasOwn(cells, field) && read(cells[field], source))
			}
			Object.values(item)
				.forEach(each => read(each, from))
		}
		orderBy?.forEach(({ by }) => read(by, list))
	}
	Object.values(value)
		.forEach(item => sortedFields(definition, item, into))
	return into
}

export function spaceOf(compiled: CompiledExpression, nouns: readonly string[], extra: readonly string[]): Space {
	let found = literals.get(compiled)
	if (!found) {
		const numbers: Threshold[] = []
		numbersIn(compiled.definition, numbers)
		// 重複的門檻不會多出候選值，只會讓每個位置多算；欄位很多的 `record` 差很多。
		found = { numbers: [...new Map(numbers.map(item => [`${item.kind} ${item.value}`, item]))
			.values()], texts: [...textsIn(compiled.definition, new Set())].sort(), use: textUseOf(compiled, rangesOf(compiled, 'raw')), sorted: sortedFields(compiled.definition, compiled.definition, new Map()) }
		literals.set(compiled, found)
	}
	const { numbers: thresholds, texts, use, sorted } = found
	const matches = limitedMatcher(MAX_POOL_STEPS)
	return nouns.map((name) => {
		const type = compiled.definition.nouns[name]!.type
		if (type.type !== 'list')
			return [name, slotOf(type as ExpressionScalarType, type as ExpressionScalarType, thresholds, texts, extra, use, matches)] as const
		const cap = listCap(compiled, name)
		const identity = identityOf(type)
		const fields = Object.keys(type.fields)
			.filter(field => field !== OWNER)
			.sort()
			.map((field) => {
				const declared = type.fields[field]!
				// 識別欄位和指到它的 ref 欄位的 text 要有足夠多個不同的值，每一筆的識別值才排得開；兩邊的候選值相同，ref 才對得到。
				const identityIn = declared.type === 'ref' ? declared.list : identity === field ? name : undefined
				const others = identityIn === undefined ? OTHER_TEXTS : Math.max(OTHER_TEXTS, listCap(compiled, identityIn))
				return [field, slotOf(fieldScalar(compiled.definition, declared), declared as ExpressionScalarType, thresholds, texts, extra, use, matches, others)] as const
			})
		const refs = Object.keys(type.fields)
			.sort()
			.flatMap((field) => {
				const declared = type.fields[field]!
				return declared.type === 'ref' ? [[field, declared.list] as const] : []
			})
		const order = [...sorted.get(name) ?? []].filter(field => field !== identity && field !== OWNER && Object.hasOwn(type.fields, field))
		return [name, { kind: 'list', fields, cap, ...(order.length > 0 ? { sorted: order } : {}), ...(identity === undefined ? {} : { identity }), refs, ...(type.inside ? { owner: { list: type.inside.list, mark: type.inside.mark } } : {}) }] as const
	})
}

/** 一個 list 最多產生幾筆。 */
function listCap(compiled: CompiledExpression, name: string): number {
	return Math.min(itemLimit(listType(compiled.definition, name)!) ?? OPEN_LIST_CAP, LIST_CAP, compiled.limits.maxListItems)
}

/** 比較識別值用的字串。 */
function cellKey(cell: Cell): string {
	return typeof cell === 'bigint' ? `n${cell}` : `s${String(cell)}`
}

/** 比較同一份清單裡的識別值用的字串：裡面的清單在自己的那一份裡不重複就好。 */
function ownKey(slot: ListSlot, row: Row, cell: Cell): string {
	return slot.owner ? `${row[OWNER]} ${cellKey(cell)}` : cellKey(cell)
}

/** 識別值的候選：enum 的值、text 的候選值，或數值從 `from` 往上（碰到上界時往下）找。 */
function identityCandidates(slot: Slot, from: Cell): readonly Cell[] {
	if (slot.kind === 'enum')
		return slot.values
	if (slot.kind === 'text')
		return slot.pool
	const number = slot as Extract<Slot, { kind: 'number' }>
	const start = from as bigint
	return Array.from({ length: 2 * LIST_CAP + 1 }, (_, index) => start + BigInt(index % 2 === 0 ? index / 2 : -(index + 1) / 2))
		.filter(value => (number.min === undefined || value >= number.min) && (number.max === undefined || value <= number.max))
}

/** 只留下 `name` 的這幾筆；拿掉的筆裡面的清單跟著拿掉，留下的改成屬於新的第幾筆。 */
export function keeping(space: Space, sample: Sample, name: string, keep: (row: Row, index: number) => boolean): Sample {
	const result = new Map(sample)
	const cut = (list: string, kept: readonly Row[], places: ReadonlyMap<bigint, bigint>): void => {
		result.set(list, kept)
		for (const [child, slot] of space) {
			if (slot.kind !== 'list' || slot.owner?.list !== list)
				continue
			const rows = (sample.get(child) as readonly Row[]).map((row, index) => ({ row, index, owner: places.get(row[OWNER] as bigint) }))
				.filter(entry => entry.owner !== undefined)
			cut(child, rows.map(({ row, owner }) => ({ ...row, [OWNER]: owner! })), new Map(rows.map(({ index }, place) => [BigInt(index), BigInt(place)])))
		}
	}
	const rows = [...(sample.get(name) as readonly Row[]).entries()].filter(([index, row]) => keep(row, index))
	cut(name, rows.map(([, row]) => row), new Map(rows.map(([index], place) => [BigInt(index), BigInt(place)])))
	return result
}

/** 外面那一筆沒有給的清單，內容拿掉。 */
export function emptied(space: Space, sample: Sample): Sample {
	return space.reduce((result, [name, slot]) => {
		if (slot.kind !== 'list' || !slot.owner)
			return result
		const { list, mark } = slot.owner
		const owners = result.get(list) as readonly Row[]
		const given = (row: Row): boolean => owners[Number(row[OWNER])]![mark] !== null
		return (result.get(name) as readonly Row[]).every(given) ? result : keeping(space, result, name, given)
	}, sample)
}

/**
 * 樣本修成符合參照完整性的輸入（D467 (2)）：識別值重複的筆換成沒用過的值，換不到時拿掉；ref 指不到的筆改指對方的某一筆（依筆的位置輪流），
 * 對方沒有任何一筆時拿掉。拿掉一筆可能讓指到它的 ref 指不到，所以重複到沒有變化為止。只有對方也在樣本裡時才修 ref，和求值相同。
 */
export function repaired(space: Space, sample: Sample): Sample {
	const lists = space.filter((entry): entry is readonly [string, ListSlot] => entry[1].kind === 'list')
	if (lists.every(([, slot]) => slot.identity === undefined && slot.refs.length === 0))
		return sample
	let result = new Map(sample)
	const rowsOf = (name: string): readonly Row[] => result.get(name) as readonly Row[]
	/** 換成新的每一筆；undefined 是拿掉。 */
	const put = (name: string, rows: readonly (Row | undefined)[]): void => {
		result.set(name, rows.map((row, index) => row ?? rowsOf(name)[index]!))
		if (rows.includes(undefined))
			result = new Map(keeping(space, result, name, (_, index) => rows[index] !== undefined))
	}
	for (const [name, slot] of lists) {
		if (slot.identity === undefined)
			continue
		const identity = slot.identity
		const fieldSlot = slot.fields.find(([field]) => field === identity)![1]
		const used = new Set<string>()
		const keyIn = (row: Row, cell: Cell): string => ownKey(slot, row, cell)
		put(name, rowsOf(name)
			.map((row) => {
				const value = [row[identity]!, ...identityCandidates(fieldSlot, row[identity]!)].find(candidate => !used.has(keyIn(row, candidate)))
				if (value === undefined)
					return undefined
				used.add(keyIn(row, value))
				return value === row[identity] ? row : { ...row, [identity]: value }
			}))
	}
	for (let changed = true; changed;) {
		changed = false
		for (const [name, slot] of lists) {
			const rows: (Row | undefined)[] = []
			/** 識別欄位同時是 ref（識別值的集合，open-sets.ts）時，已經用掉的對方的識別值：改指的不能重複，沒有剩下的就拿掉。 */
			const taken = new Set(slot.refs.some(([field]) => field === slot.identity)
				? rowsOf(name)
						.map(row => ownKey(slot, row, row[slot.identity!]!))
				: [])
			for (const [index, row] of rowsOf(name)
				.entries()) {
				let next: Row | undefined = row
				for (const [field, target] of slot.refs) {
					const targetSlot = space.find(([candidate]) => candidate === target)?.[1] as ListSlot | undefined
					// 沒有值的 ref 不指到任何一筆（D498 (1)）。
					if (!next || !targetSlot || next[field] === null)
						continue
					const ids = rowsOf(target)
						.map(item => item[targetSlot.identity!]!)
					if (ids.some(id => cellKey(id) === cellKey(next![field]!)))
						continue
					const free = field === slot.identity ? ids.filter(id => !taken.has(ownKey(slot, row, id))) : ids
					const chosen = free[index % free.length]
					next = chosen === undefined ? undefined : { ...next, [field]: chosen }
					if (field === slot.identity && chosen !== undefined)
						taken.add(ownKey(slot, row, chosen))
				}
				rows.push(next)
				changed ||= next !== row
			}
			put(name, rows)
		}
	}
	return result
}

/** 範圍裡最靠近 0 的值：縮小的目標，也是沒有界的那一邊的起點。 */
export function anchor(slot: Extract<Slot, { kind: 'number' }>): bigint {
	return slot.min !== undefined && slot.min > 0n ? slot.min : slot.max !== undefined && slot.max < 0n ? slot.max : 0n
}

function clamp(slot: Extract<Slot, { kind: 'number' }>, value: bigint): bigint {
	return slot.min !== undefined && value < slot.min ? slot.min : slot.max !== undefined && value > slot.max ? slot.max : value
}

/** 角落的值：下界（`high` 是上界）；沒有那一邊的界時取最靠近 0 的值。 */
function corner(slot: Slot, high: boolean): Cell {
	if (slot.kind === 'boolean')
		return high
	if (slot.kind === 'enum')
		return slot.values[high ? slot.values.length - 1 : 0]!
	if (slot.kind === 'text')
		return slot.pool[high ? slot.pool.length - 1 : 0]!
	if (slot.kind === 'set')
		return high ? slot.values : []
	return (high ? slot.max : slot.min) ?? anchor(slot)
}

/** 產生一份清單的每一筆；接成一份的，外面的每一筆各產生一份（`drawn` 裡外面的已經產生好），合起來到 {@link POOL_CAP} 筆為止。 */
function drawRows(slot: ListSlot, drawn: Sample, length: () => number, row: () => Row): readonly Row[] {
	if (!slot.owner)
		return Array.from({ length: length() }, row)
	const rows: Row[] = []
	for (const index of (drawn.get(slot.owner.list) as readonly Row[]).keys())
		rows.push(...Array.from({ length: Math.min(length(), POOL_CAP - rows.length) }, () => ({ ...row(), [OWNER]: BigInt(index) })))
	return rows
}

function cornerSample(space: Space, high: boolean, length: (cap: number) => number): Map<string, Cell | readonly Row[]> {
	const drawn = new Map<string, Cell | readonly Row[]>()
	for (const [name, slot] of space) {
		drawn.set(name, slot.kind !== 'list'
			? corner(slot, high)
			: drawRows(slot, drawn, () => length(slot.cap), () => Object.fromEntries(slot.fields.map(([field, fieldSlot]) => [field, corner(fieldSlot, high)]))))
	}
	return drawn
}

/** 有值沒有值各一半：沒有值的情況只有一種，幾個樣本就碰得到。 */
function randomCell(slot: Slot, random: Random): Cell {
	return slot.optional && random.int(2) === 0 ? null : randomGiven(slot, random)
}

function randomGiven(slot: Slot, random: Random): Cell {
	if (slot.kind === 'boolean')
		return random.int(2) === 1
	if (slot.kind === 'enum')
		return slot.values[random.int(slot.values.length)]!
	if (slot.kind === 'text')
		return slot.pool[random.int(slot.pool.length)]!
	if (slot.kind === 'set')
		return slot.values.filter(() => random.int(2) === 1)
	const roll = random.int(10)
	if (roll < 5)
		return slot.pool[random.int(slot.pool.length)]!
	if (roll < 7)
		return clamp(slot, anchor(slot) + BigInt(random.int(33) - 16))
	if (slot.min !== undefined && slot.max !== undefined)
		return slot.min + random.below(slot.max - slot.min + 1n)
	// 沒有界的那一邊：位數隨機（1 到 18 位）的距離。
	const distance = random.below(10n ** BigInt(1 + random.int(18)))
	if (slot.min !== undefined)
		return slot.min + distance
	if (slot.max !== undefined)
		return slot.max - distance
	return random.int(2) === 1 ? distance : -distance
}

/**
 * 被 `collect` 排序的清單一半的機會讓後面的筆照抄前一筆排序用的欄位（只抄前幾層或全部）：隨機的值很少剛好相同，並列時的樣子要這樣才看得到。沒有排序時不多取亂數。
 */
function withTies(slot: ListSlot, rows: readonly Row[], random: Random): readonly Row[] {
	const { sorted } = slot
	if (!sorted || rows.length < 2 || random.int(2) === 0)
		return rows
	const result: Row[] = []
	for (const row of rows) {
		const previous = result.at(-1)
		result.push(previous
			? { ...row, ...Object.fromEntries(sorted.slice(0, random.int(sorted.length + 1))
					.map(field => [field, previous[field]!])) }
			: row)
	}
	return result
}

/** 要檢查的樣本，依序產生。 */
export function* samplesOf(space: Space, random: Random, budget: number): Generator<Sample> {
	// 角落和「一次只動一個位置」的樣本不重複：沒有 list 的時候四個角落只有兩種。
	const seen = new Set<string>()
	const fresh = (candidate: Sample): boolean => {
		const key = JSON.stringify([...candidate], (_, value: unknown) => typeof value === 'bigint' ? `${value}` : value)
		return seen.size !== seen.add(key).size
	}
	const corners = [
		cornerSample(space, false, () => 0),
		cornerSample(space, true, cap => cap),
		cornerSample(space, false, cap => cap),
		cornerSample(space, true, cap => Math.min(1, cap)),
		cornerSample(space, false, cap => Math.min(1, cap)),
	]
	yield* corners.filter(fresh)
	// 可以沒有值的位置全部沒有值，list 是一筆和取到上限（D498 (1)）。
	if (space.some(([, slot]) => slot.kind === 'list' ? slot.fields.some(([, field]) => field.optional) : slot.optional)) {
		const bare = (sample: Sample): Sample => new Map(space.map(([name, slot]) => [name, slot.kind !== 'list'
			? slot.optional ? null : sample.get(name)!
			: (sample.get(name) as readonly Row[]).map(row => ({ ...row, ...Object.fromEntries(slot.fields.filter(([, field]) => field.optional)
					.map(([field]) => [field, null])) }))]))
		yield* [bare(corners[4]!), bare(corners[2]!)].filter(fresh)
	}
	// 一次只動一個位置：每個位置的第 1 個候選值、每個位置的第 2 個候選值……輪流，每個位置都輪得到。
	const base = corners[4]!
	const places: { readonly pool: readonly Cell[], readonly at: (value: Cell) => Sample }[] = []
	/** 這個位置輪流取的候選值。 */
	const tried = (slot: Slot): readonly Cell[] | undefined => {
		const given = slot.kind === 'number' ? slot.pool : slot.kind === 'text' ? slot.first : undefined
		return slot.optional ? [null, ...given ?? []] : given
	}
	for (const [name, slot] of space) {
		if (slot.kind !== 'list') {
			places.push({ pool: tried(slot) ?? [], at: value => new Map(base)
				.set(name, value) })
			continue
		}
		// 上限是 0 筆，或外面那一層的上限是 0 筆。
		if ((base.get(name) as readonly Row[]).length === 0)
			continue
		for (const [field, fieldSlot] of slot.fields) {
			const pool = tried(fieldSlot)
			if (pool) {
				places.push({ pool, at: value => new Map(base)
					.set(name, [{ ...(base.get(name) as readonly Row[])[0]!, [field]: value }]) })
			}
		}
	}
	let left = Math.floor(budget / 2)
	const longest = Math.max(0, ...places.map(place => place.pool.length))
	for (let round = 0; round < longest && left > 0; round++) {
		for (const place of places) {
			if (round >= place.pool.length)
				continue
			const candidate = place.at(place.pool[round]!)
			if (fresh(candidate) && left-- > 0)
				yield candidate
		}
	}
	for (let index = 0; ; index++) {
		let rest = index
		let combinations = 1
		const drawn = new Map<string, Cell | readonly Row[]>()
		for (const [name, slot] of space) {
			if (slot.kind === 'list') {
				const length = (): number => {
					const roll = random.int(8)
					return roll === 0 ? 0 : roll === 1 ? Math.min(1, slot.cap) : roll === 2 ? slot.cap : random.int(slot.cap + 1)
				}
				drawn.set(name, withTies(slot, drawRows(slot, drawn, length, () => Object.fromEntries(slot.fields.map(([field, fieldSlot]) => [field, randomCell(fieldSlot, random)]))), random))
				continue
			}
			// 可以沒有值的不輪流：先決定有沒有值，再隨機取。
			const size = slot.optional ? 0 : slot.kind === 'boolean' ? 2 : slot.kind === 'enum' ? slot.values.length : 0
			if (size === 0 || combinations > CYCLE_LIMIT) {
				drawn.set(name, randomCell(slot, random))
				continue
			}
			// 純量的 enum 和 boolean 照樣本的編號輪流（混合進位），值少的時候每一種組合都取得到。
			const digit = rest % size
			rest = Math.floor(rest / size)
			combinations *= size
			drawn.set(name, slot.kind === 'boolean' ? digit === 1 : (slot as Extract<Slot, { kind: 'enum' }>).values[digit]!)
		}
		yield drawn
	}
}

/** 一個位置收的每一個值；沒有上下界、是文字，或比 `most` 個多時是 undefined。 */
function everyCell(slot: Slot, most: number): readonly Cell[] | undefined {
	const given = ((): readonly Cell[] | undefined => {
		switch (slot.kind) {
			case 'boolean': return [false, true]
			case 'enum': return slot.values
			case 'set': return 2 ** slot.values.length > most ? undefined : Array.from({ length: 2 ** slot.values.length }, (_, chosen) => slot.values.filter((_, at) => Math.floor(chosen / 2 ** at) % 2 === 1))
			case 'number': {
				const { min, max } = slot
				return min === undefined || max === undefined || max - min >= BigInt(most) ? undefined : Array.from({ length: Number(max - min) + 1 }, (_, at) => min + BigInt(at))
			}
			case 'text': return undefined
		}
	})()
	return given && (slot.optional || slot.within !== undefined ? [...given, null] : given)
}

/** 全部的合法輸入（{@link repaired} 之後可能重複）；讀到 list、有位置列不完，或比 `most` 組多時是 undefined。 */
export function everySample(space: Space, most: number): readonly Sample[] | undefined {
	let all: readonly Sample[] = [new Map()]
	for (const [name, slot] of space) {
		const cells = slot.kind === 'list' ? undefined : everyCell(slot, most)
		if (!cells || all.length * cells.length > most)
			return undefined
		all = all.flatMap(sample => cells.map(cell => new Map(sample)
			.set(name, cell)))
	}
	return all
}

/** 從 `starts` 出發時，一次改一個地方的機會是一半，改兩個、三個的各四分之一。 */
const CHANGES = [1, 1, 2, 3] as const

/**
 * 從 `starts`（檢查得到主張的輸入，至少一組）隨機挑一組，改一到三個地方：純量或一筆的一個欄位換值，或多一筆、少一筆。換的值一半照 {@link randomCell}，數值另外有相鄰的一格，文字另外有只差一個字的（{@link varied}），其餘抄同一組輸入裡同一種位置的值——
 * 「指到同一間」「時間相接」這種條件，隨機取的值很少剛好相同。多出來的一筆照抄同一份的某一筆再改一個欄位。`starts` 可以邊拿邊加。
 */
export function* nearby(space: Space, random: Random, starts: readonly Sample[]): Generator<Sample> {
	const sameKind = (a: Slot, b: Slot): boolean => a.kind === b.kind && (a.kind !== 'number' || (a.scale === (b as typeof a).scale && a.time === (b as typeof a).time))
	const allowed = (slot: Slot, cell: Cell): boolean => slot.kind === 'number'
		? clamp(slot, cell as bigint) === cell
		: slot.kind === 'enum'
			? slot.values.includes(cell as string)
			: slot.kind === 'set' ? (cell as readonly string[]).every(item => slot.values.includes(item)) : slot.kind !== 'text' || slot.pool.includes(cell as string) || slot.accepts?.(cell as string) === true
	const changed = (sample: Sample, slot: Slot, cell: Cell): Cell => {
		const roll = random.int(4)
		if (slot.kind === 'boolean' && cell !== null && !slot.optional)
			return !cell
		if (roll === 0 && slot.kind === 'number' && cell !== null)
			return clamp(slot, (cell as bigint) + (random.int(2) === 0 ? 1n : -1n))
		if (roll === 0 && slot.kind === 'text' && slot.accepts && cell !== null) {
			const text = varied(cell as string, random)
			if (slot.accepts(text))
				return text
		}
		if (roll < 2) {
			const others = space.flatMap(([name, other]): readonly Cell[] => other.kind !== 'list'
				? sameKind(slot, other) ? [sample.get(name) as Cell] : []
				: other.fields.flatMap(([field, fieldSlot]) => sameKind(slot, fieldSlot) ? (sample.get(name) as readonly Row[]).map(row => row[field]!) : []))
				.filter(value => value !== null && allowed(slot, value))
			if (others.length > 0)
				return others[random.int(others.length)]!
		}
		return randomCell(slot, random)
	}
	const once = (sample: Sample): Sample => {
		const [name, slot] = space[random.int(space.length)]!
		if (slot.kind !== 'list') {
			return new Map(sample)
				.set(name, changed(sample, slot, sample.get(name) as Cell))
		}
		const rows = sample.get(name) as readonly Row[]
		const roll = random.int(8)
		if (rows.length > 0 && roll === 0) {
			const gone = random.int(rows.length)
			return keeping(space, sample, name, (_, index) => index !== gone)
		}
		const edited = (row: Row): Row => {
			if (slot.fields.length === 0)
				return row
			const [field, fieldSlot] = slot.fields[random.int(slot.fields.length)]!
			return { ...row, [field]: changed(sample, fieldSlot, row[field]!) }
		}
		if (roll < 3 || rows.length === 0) {
			const owners = slot.owner ? (sample.get(slot.owner.list) as readonly Row[]).length : 1
			if (rows.length >= (slot.owner ? POOL_CAP : slot.cap) || owners === 0)
				return sample
			const drawn = rows.length > 0 ? edited(rows[random.int(rows.length)]!) : Object.fromEntries(slot.fields.map(([field, fieldSlot]) => [field, randomCell(fieldSlot, random)]))
			const added: Row = slot.owner ? { ...drawn, [OWNER]: BigInt(random.int(owners)) } : drawn
			// 接成一份的照外面那一筆的順序排，每一份不超過自己的上限。
			if (slot.owner && rows.filter(row => row[OWNER] === added[OWNER]).length >= slot.cap)
				return sample
			const at = slot.owner ? rows.filter(row => (row[OWNER] as bigint) <= (added[OWNER] as bigint)).length : rows.length
			return inserted(space, sample, name, at, added)
		}
		const target = random.int(rows.length)
		return new Map(sample)
			.set(name, rows.map((row, index) => index === target ? edited(row) : row))
	}
	for (;;) {
		let sample = starts[random.int(starts.length)]!
		for (let left: number = CHANGES[random.int(CHANGES.length)]!; left > 0; left--)
			sample = once(sample)
		yield sample
	}
}

/** 換掉、多一個或少一個字：數字換數字、字母換同樣大小寫的字母，符合樣式的多半還是符合。`pool` 裡的文字只有幾十個，前提也是樣式時符合的更少（D526）。 */
function varied(text: string, random: Random): string {
	const letters = [...text]
	if (letters.length === 0)
		return text
	const at = random.int(letters.length)
	const old = letters[at]!
	const roll = random.int(6)
	if (roll < 2)
		return [...letters.slice(0, at), ...(roll === 0 ? [old, old] : []), ...letters.slice(at + 1)].join('')
	const alphabet = ['0123456789', 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find(item => item.includes(old)) ?? old
	return [...letters.slice(0, at), alphabet[random.int(alphabet.length)]!, ...letters.slice(at + 1)].join('')
}

/** 在第 `at` 筆的位置多一筆；後面的往後移，它們裡面的清單跟著改成屬於新的第幾筆。 */
function inserted(space: Space, sample: Sample, name: string, at: number, row: Row): Sample {
	const rows = sample.get(name) as readonly Row[]
	const result = new Map(sample)
		.set(name, [...rows.slice(0, at), row, ...rows.slice(at)])
	for (const [child, slot] of space) {
		if (slot.kind === 'list' && slot.owner?.list === name)
			result.set(child, (result.get(child) as readonly Row[]).map(item => (item[OWNER] as bigint) >= BigInt(at) ? { ...item, [OWNER]: (item[OWNER] as bigint) + 1n } : item))
	}
	return result
}

/** 一筆寫成輸入：沒有值的欄位省略（D498 (1)）。 */
function shownRow(slot: ListSlot, row: Row): Readonly<Record<string, ExpressionInputScalar>> {
	const cells = Object.fromEntries(slot.fields.filter(([field]) => row[field] !== null)
		.map(([field, fieldSlot]) => [field, shownCell(fieldSlot, row[field]!)]))
	return slot.owner ? { ...cells, [OWNER]: String(row[OWNER]) } : cells
}

function shownCell(slot: Slot, cell: Exclude<Cell, null>): ExpressionInputScalar {
	// instant 的範圍在能寫的範圍裡，所以寫得成 ISO 8601。
	return slot.kind === 'number' ? shownNumber(slot.time, canonicalDecimal(fromUnits(cell as bigint, slot.scale)))! : cell as ExpressionInputScalar
}

export function inputsOf(space: Space, sample: Sample): ExpressionInputs {
	return Object.fromEntries(space.map(([name, slot]): [string, ExpressionInputValue] => [name, slot.kind !== 'list'
		? sample.get(name) === null ? null : shownCell(slot, sample.get(name) as Exclude<Cell, null>)
		: (sample.get(name) as readonly Row[]).map(row => shownRow(slot, row))]))
}

function readCell(slot: Slot, value: ExpressionInputScalar | null | undefined): Cell {
	if (value === null || value === undefined)
		return null
	return slot.kind === 'number' ? toUnits(secondsOf(slot.time, value as string)!, slot.scale)! : value
}

/** 一組合法的輸入換成樣本。 */
export function sampleOf(space: Space, inputs: ExpressionInputs): Sample {
	return new Map(space.map(([name, slot]): [string, Cell | readonly Row[]] => [name, slot.kind !== 'list'
		? readCell(slot, inputs[name] as ExpressionInputScalar | null)
		: (inputs[name] as readonly Readonly<Record<string, ExpressionInputScalar>>[]).map(row => ({
				...Object.fromEntries(slot.fields.map(([field, fieldSlot]) => [field, readCell(fieldSlot, row[field])])),
				...(slot.owner ? { [OWNER]: BigInt(row[OWNER] as string) } : {}),
			}))]))
}

/** 一個位置最簡單的值：`onlyIf` 的條件變成成立時，它和裡面必填的都要補上。 */
function simplest(slot: Slot): Cell {
	switch (slot.kind) {
		case 'boolean':
			return false
		case 'number':
			return anchor(slot)
		case 'enum':
			return slot.values[0]!
		case 'text':
			return slot.pool[0]!
		case 'set':
			return []
	}
}

/**
 * 樣本照外層的 `record` 有沒有給、和 `onlyIf` 修正：外層沒有值時裡面的都沒有值；`onlyIf` 的條件不成立時沒有值，成立時有值。沒有 `within`、`onlyIf` 的樣本原樣回傳。
 */
export function nested(space: Space, sample: Sample): Sample {
	const bound = ([, slot]: readonly [string, Slot]): boolean => slot.within !== undefined || slot.onlyIf !== undefined
	const cleared = <T extends Readonly<Record<string, Cell>>>(slots: readonly (readonly [string, Slot])[], cells: T): T => {
		const result: Record<string, Cell> = { ...cells }
		const slotAt = new Map(slots)
		const settled = new Set<string>()
		// 決定它的（外層的標記、`onlyIf` 看的欄位）先修正好。
		const settle = (name: string): Cell => {
			if (settled.has(name))
				return result[name]!
			settled.add(name)
			const slot = slotAt.get(name)!
			const outside = slot.within !== undefined && settle(slot.within) === null
			if (outside || (slot.onlyIf && !slot.onlyIf.values.includes(settle(slot.onlyIf.key) as string)))
				result[name] = null
			else if (!slot.optional && result[name] === null)
				result[name] = simplest(slot)
			return result[name]!
		}
		slots.forEach(([name]) => settle(name))
		return result as T
	}
	if (!space.some(([name, slot]) => slot.kind === 'list' ? slot.fields.some(bound) : bound([name, slot])))
		return sample
	const scalars = space.filter((entry): entry is readonly [string, Slot] => entry[1].kind !== 'list')
	const result = new Map(sample)
	if (scalars.some(bound)) {
		for (const [name, cell] of Object.entries(cleared(scalars, Object.fromEntries(scalars.map(([key]) => [key, sample.get(key) as Cell])))))
			result.set(name, cell)
	}
	for (const [name, slot] of space) {
		if (slot.kind === 'list' && slot.fields.some(bound))
			result.set(name, (sample.get(name) as readonly Row[]).map(row => cleared(slot.fields, row)))
	}
	return result
}

/** 每個樣本都修成合法的輸入：外層的 `record` 沒有給時裡面的都沒有值，沒有給的清單沒有內容，`onlyIf` 的條件成立時才有值，並符合參照完整性。 */
export function* repairedSamples(space: Space, samples: Generator<Sample>): Generator<Sample> {
	// 補參照完整性會換掉識別值；`onlyIf` 看的是識別欄位時要再修一次，第二次識別值已經不重複，不會再換。
	const again = space.some(([, slot]) => slot.kind === 'list' && slot.fields.some(([, field]) => field.onlyIf && field.onlyIf.key === slot.identity))
	for (const sample of samples) {
		const once = repaired(space, emptied(space, nested(space, sample)))
		yield again ? repaired(space, emptied(space, nested(space, once))) : once
	}
}
