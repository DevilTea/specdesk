// 抽樣（W-03b3、D347 第 1 點、D328）：依名詞的型別和範圍產生合法輸入，拿去檢查一個主張；找到反例時縮到局部最小。
// 同一份定義、主張、種子和預算，產生的樣本、找到的反例和縮小的結果一定相同：亂數只用這裡的產生器，不讀時間和環境。
//
// 樣本的順序：
// 1. 角落：每個名詞都取下界或上界，list 是空的、一筆或取到上限。
// 2. 一次只動一個位置：其他名詞留在下界、list 只有一筆，一個純量名詞或一個欄位輪流取它的候選值。候選值是範圍的兩端、
//    0、呼叫端另外給的門檻和定義裡的每個數值常數（比較的門檻、宣告的範圍），各取格點上的本身和兩側；幣別和單位跟這個
//    位置相同的常數排在前面。定義用到樣式或 `foldCase` 時，text 輪流取樣式的邊界和只差大小寫的字面值（D497）。這一段最多用一半的預算。
// 3. 隨機：每個數值一半的機會取候選值，其餘取靠近 0 的小值或整個範圍裡的值；純量的 enum 和 boolean 輪流取每個值。
// duration、instant 照數值（秒數）產生，寫成 ISO 8601（D465）。text 從定義裡的 text 字面值和幾個不同的短字串裡取（D467 (1)）；定義用到
// 樣式時加上由每個樣式反過來產生的符合和不符合的文字，用到 `foldCase` 時加上只差大小寫的文字，型別有 `pattern` 時只留符合的（D497）。
// 集合是 enum 值的任意子集合（D466）。
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { TextUse } from './linear-text'
import type { StepBudget } from './pattern'
import type { ClaimTarget, ExpressionClaim, ExpressionProofIncompleteReason, ExpressionProofLimits, ExpressionProofMethod } from './proof'
import type { TimeKind } from './time'
import type { ExpressionDiagnostic, ExpressionInputs, ExpressionInputScalar, ExpressionInputValue, ExpressionScalarType } from './types'
import { canonicalDecimal, ceilUnits, floorUnits, fromUnits, toUnits } from '../core/lattice'
import { diagnostic, getCompiled } from './definition'
import { longTexts, textUseOf } from './linear-text'
import { fieldScalar, listType } from './lists'
import { limitedMatcher, patternTexts, spend } from './pattern'
import { checkClaim, claimNouns, proveExpression, rangesOf, readClaim } from './proof'
import { NUMBER } from './shape'
import { caseVariants, compareText, textLength } from './text'
import { latticeOf, numericBound, secondsOf, shownNumber, timeOf } from './time'

/** 抽樣的設定。 */
export interface ExpressionSamplingOptions {
	/** 亂數的種子。沒給時用定義的內容算，所以同一份定義每次的結果相同。 */
	seed?: string
	/** 最多檢查幾個樣本。 */
	samples?: number
	/** 縮小反例時最多試幾個候選。 */
	shrinkSteps?: number
	/** 另外的門檻（十進位字串），例如呼叫端的表格用到的區間端點；產生器會取它們在格點上的本身和兩側。 */
	thresholds?: readonly string[]
}

export const DEFAULT_EXPRESSION_SAMPLING: Readonly<{ samples: number, shrinkSteps: number }> = Object.freeze({ samples: 200, shrinkSteps: 500 })

/**
 * 樣本的去向：`checked` 是檢查到主張的（包括反例那一個）；`unmet` 是前提不成立；`discarded` 是性質的第二組輸入超出範圍；
 * `failed` 是求值失敗（主張不把它當反例時）；`limited` 是超過求值的上限。
 */
export interface ExpressionSampleCounts {
	samples: number
	checked: number
	unmet: number
	discarded: number
	failed: number
	limited: number
}

/**
 * 抽樣的結果：
 * - `passed`：檢查到的樣本都沒有反例。這只是抽樣通過，不是證明。
 * - `counterexample`：`inputs` 是縮小之後的反例，寫法和求值的輸入相同；主張是性質時 `followUp` 是它的第二組輸入。
 *   `minimal` 是有沒有縮到局部最小：拿掉 list 的任何一筆、任何一個數值往 0（或範圍最靠近 0 的一端）走一格、enum 換成
 *   排在前面的值、boolean 從 true 換成 false，都不再是反例。縮小的預算先用完時是 false。
 * - `incomplete`：`invalid` 是 handle 或主張不合法；`no-samples` 是沒有任何樣本檢查到主張（全部是前提不成立、捨棄或
 *   求值失敗）；`limit` 是主張是 `defined`、而且有樣本超過求值的上限（`diagnostics` 是那個上限）；`budget` 是比對樣式的步數用完，沒有
 *   檢查完全部的樣本，也還沒找到反例（`counts` 是用完之前檢查的）。
 */
export type ExpressionSampleResult
	= | { status: 'passed', counts: ExpressionSampleCounts }
		| { status: 'counterexample', inputs: ExpressionInputs, followUp?: ExpressionInputs, minimal: boolean, counts: ExpressionSampleCounts }
		| { status: 'incomplete', reason: 'invalid' | 'no-samples' | 'limit' | 'budget', counts?: ExpressionSampleCounts, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * 先證明、證不出再抽樣的結果（D347 第 4 點）：
 * - `proved`：證明。
 * - `counterexample`：反例，縮小過；`found` 是證明層找到的還是抽樣找到的。
 * - `sampled`：證不出（`proof` 是原因），抽樣沒有反例。
 * - `incomplete`：主張不合法，或證不出、抽樣也沒有完成（`proof` 是證不出的原因）。`vacuous` 是主張是性質、而且證明了沒有
 *   任何輸入檢查得到它（前提不會成立、第二組輸入一定超出範圍，或求值一定失敗）；`method` 是這個證明的方法。
 */
export type ExpressionCheckResult
	= | { status: 'proved', method: ExpressionProofMethod }
		| { status: 'incomplete', reason: 'vacuous', method: ExpressionProofMethod }
		| { status: 'counterexample', found: 'proof' | 'sample', inputs: ExpressionInputs, followUp?: ExpressionInputs, minimal: boolean, counts?: ExpressionSampleCounts }
		| { status: 'sampled', proof: { reason: ExpressionProofIncompleteReason, diagnostics: readonly ExpressionDiagnostic[] }, counts: ExpressionSampleCounts }
		| { status: 'incomplete', reason: 'invalid' | 'no-samples' | 'limit' | 'budget', proof?: { reason: ExpressionProofIncompleteReason, diagnostics: readonly ExpressionDiagnostic[] }, counts?: ExpressionSampleCounts, diagnostics: readonly ExpressionDiagnostic[] }

/** 一個純量位置：數值用格點上的整數（值乘上 10^scale）表示，duration、instant 是秒數（`time`）。 */
type Slot = GivenSlot & {
	/** 可以沒有值（D498 (1)）：值是 null。 */
	readonly optional?: true
}
type GivenSlot
	= | { readonly kind: 'number', readonly scale: number, readonly min?: bigint, readonly max?: bigint, readonly pool: readonly bigint[], readonly time?: TimeKind }
		| { readonly kind: 'boolean' }
		| { readonly kind: 'enum', readonly values: readonly string[] }
		/** text 從 `pool` 裡取；`first` 是「一次只動一個位置」時依序試的（定義用到樣式、`foldCase` 或先後時才有，D497）。 */
		| { readonly kind: 'text', readonly pool: readonly string[], readonly first: readonly string[] }
		/** 集合是 `values` 的子集合，照 `values` 的順序。 */
		| { readonly kind: 'set', readonly values: readonly string[] }
/** list：`identity` 是識別欄位，`refs` 是每個 ref 欄位指到的 list（D467 (2)）。 */
interface ListSlot { readonly kind: 'list', readonly fields: readonly (readonly [string, Slot])[], readonly cap: number, readonly identity?: string, readonly refs: readonly (readonly [string, string])[] }
/** 一個位置的值；null 是沒有值。 */
type Cell = bigint | boolean | string | readonly string[] | null
type Row = Readonly<Record<string, Cell>>
type Sample = ReadonlyMap<string, Cell | readonly Row[]>
type Matcher = ReturnType<typeof limitedMatcher>
type Space = readonly (readonly [string, Slot | ListSlot])[]

/** 產生的 list 最多幾筆；`maxItems` 或求值的 `maxListItems` 比它小時取到比較小的那個。 */
const LIST_CAP = 32
/** list 沒有 `maxItems` 時最多產生幾筆。 */
const OPEN_LIST_CAP = 8
/** 輪流取值的 enum 和 boolean 組合數超過這個數之後，後面的名詞改成隨機取。 */
const CYCLE_LIMIT = 64
const MASK = (1n << 64n) - 1n
/** 抽樣檢查一個主張（或 mutant、分支、切換點）時最多比對幾步樣式；縮小反例另外有一份一樣多的。 */
export const MAX_SAMPLE_STEPS = 10_000_000
/** 挑 text 的候選值時最多比對幾步；用完之後沒比過的不當候選。 */
const MAX_POOL_STEPS = 2_000_000

/** 決定性的亂數：種子字串做 FNV-1a 雜湊，再用 64 位元的線性同餘產生器，每次取高 32 位元。 */
function generator(seed: string) {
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
function stable(value: unknown): string {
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

const literals = new WeakMap<CompiledExpression, { readonly numbers: readonly Threshold[], readonly texts: readonly string[], readonly use: TextUse | undefined }>()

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
function slotOf(type: ExpressionScalarType, optional: boolean, ...rest: SlotOptions): Slot {
	const slot = givenSlot(type, ...rest)
	return optional ? { ...slot, optional } : slot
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
			: [] }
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

function spaceOf(compiled: CompiledExpression, nouns: readonly string[], extra: readonly string[]): Space {
	let found = literals.get(compiled)
	if (!found) {
		const numbers: Threshold[] = []
		numbersIn(compiled.definition, numbers)
		found = { numbers, texts: [...textsIn(compiled.definition, new Set())].sort(), use: textUseOf(compiled, rangesOf(compiled, 'raw')) }
		literals.set(compiled, found)
	}
	const { numbers: thresholds, texts, use } = found
	const matches = limitedMatcher(MAX_POOL_STEPS)
	return nouns.map((name) => {
		const type = compiled.definition.nouns[name]!.type
		if (type.type !== 'list')
			return [name, slotOf(type as ExpressionScalarType, type.optional === true, thresholds, texts, extra, use, matches)] as const
		const cap = listCap(compiled, name)
		const fields = Object.keys(type.fields)
			.sort()
			.map((field) => {
				const declared = type.fields[field]!
				// 識別欄位和指到它的 ref 欄位的 text 要有足夠多個不同的值，每一筆的識別值才排得開；兩邊的候選值相同，ref 才對得到。
				const identityOf = declared.type === 'ref' ? declared.list : type.identity === field ? name : undefined
				const others = identityOf === undefined ? OTHER_TEXTS : Math.max(OTHER_TEXTS, listCap(compiled, identityOf))
				return [field, slotOf(fieldScalar(compiled.definition, declared), declared.optional === true, thresholds, texts, extra, use, matches, others)] as const
			})
		const refs = Object.keys(type.fields)
			.sort()
			.flatMap((field) => {
				const declared = type.fields[field]!
				return declared.type === 'ref' ? [[field, declared.list] as const] : []
			})
		return [name, { kind: 'list', fields, cap, ...(type.identity === undefined ? {} : { identity: type.identity }), refs }] as const
	})
}

/** 一個 list 最多產生幾筆。 */
function listCap(compiled: CompiledExpression, name: string): number {
	return Math.min(listType(compiled.definition, name)!.maxItems ?? OPEN_LIST_CAP, LIST_CAP, compiled.limits.maxListItems)
}

/** 比較識別值用的字串。 */
function cellKey(cell: Cell): string {
	return typeof cell === 'bigint' ? `n${cell}` : `s${String(cell)}`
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

/**
 * 樣本修成符合參照完整性的輸入（D467 (2)）：識別值重複的筆換成沒用過的值，換不到時拿掉；ref 指不到的筆改指對方的某一筆（依筆的位置輪流），
 * 對方沒有任何一筆時拿掉。拿掉一筆可能讓指到它的 ref 指不到，所以重複到沒有變化為止。只有對方也在樣本裡時才修 ref，和求值相同。
 */
function repaired(space: Space, sample: Sample): Sample {
	const lists = space.filter((entry): entry is readonly [string, ListSlot] => entry[1].kind === 'list')
	if (lists.every(([, slot]) => slot.identity === undefined && slot.refs.length === 0))
		return sample
	const result = new Map(sample)
	const rowsOf = (name: string): readonly Row[] => result.get(name) as readonly Row[]
	for (const [name, slot] of lists) {
		if (slot.identity === undefined)
			continue
		const identity = slot.identity
		const fieldSlot = slot.fields.find(([field]) => field === identity)![1]
		const used = new Set<string>()
		const rows: Row[] = []
		for (const row of rowsOf(name)) {
			const value = [row[identity]!, ...identityCandidates(fieldSlot, row[identity]!)].find(candidate => !used.has(cellKey(candidate)))
			if (value === undefined)
				continue
			used.add(cellKey(value))
			rows.push(value === row[identity] ? row : { ...row, [identity]: value })
		}
		result.set(name, rows)
	}
	for (let changed = true; changed;) {
		changed = false
		for (const [name, slot] of lists) {
			const rows: Row[] = []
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
					next = ids.length === 0 ? undefined : { ...next, [field]: ids[index % ids.length]! }
				}
				if (next)
					rows.push(next)
				changed ||= next !== row
			}
			result.set(name, rows)
		}
	}
	return result
}

/** 範圍裡最靠近 0 的值：縮小的目標，也是沒有界的那一邊的起點。 */
function anchor(slot: Extract<Slot, { kind: 'number' }>): bigint {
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

function cornerSample(space: Space, high: boolean, length: (cap: number) => number): Map<string, Cell | readonly Row[]> {
	return new Map(space.map(([name, slot]): [string, Cell | readonly Row[]] => [name, slot.kind !== 'list'
		? corner(slot, high)
		: Array.from({ length: length(slot.cap) }, () => Object.fromEntries(slot.fields.map(([field, fieldSlot]) => [field, corner(fieldSlot, high)])))]))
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

/** 要檢查的樣本，依序產生。 */
function* samplesOf(space: Space, random: Random, budget: number): Generator<Sample> {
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
		if (slot.cap === 0)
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
				const roll = random.int(8)
				const length = roll === 0 ? 0 : roll === 1 ? Math.min(1, slot.cap) : roll === 2 ? slot.cap : random.int(slot.cap + 1)
				drawn.set(name, Array.from({ length }, () => Object.fromEntries(slot.fields.map(([field, fieldSlot]) => [field, randomCell(fieldSlot, random)]))))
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

/** 一筆寫成輸入：沒有值的欄位省略（D498 (1)）。 */
function shownRow(slot: ListSlot, row: Row): Readonly<Record<string, ExpressionInputScalar>> {
	return Object.fromEntries(slot.fields.filter(([field]) => row[field] !== null)
		.map(([field, fieldSlot]) => [field, shownCell(fieldSlot, row[field]!)]))
}

function shownCell(slot: Slot, cell: Exclude<Cell, null>): ExpressionInputScalar {
	// instant 的範圍在能寫的範圍裡，所以寫得成 ISO 8601。
	return slot.kind === 'number' ? shownNumber(slot.time, canonicalDecimal(fromUnits(cell as bigint, slot.scale)))! : cell as ExpressionInputScalar
}

function inputsOf(space: Space, sample: Sample): ExpressionInputs {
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
function sampleOf(space: Space, inputs: ExpressionInputs): Sample {
	return new Map(space.map(([name, slot]): [string, Cell | readonly Row[]] => [name, slot.kind !== 'list'
		? readCell(slot, inputs[name] as ExpressionInputScalar | null)
		: (inputs[name] as readonly Readonly<Record<string, ExpressionInputScalar>>[]).map(row => Object.fromEntries(slot.fields.map(([field, fieldSlot]) => [field, readCell(fieldSlot, row[field])])))]))
}

/**
 * 把反例縮到局部最小：list 先清空、再一筆一筆拿掉；數值往最靠近 0 的值走（先直接換成目標，不行再用二分找還是反例的
 * 最近一格）；enum 換成排在前面的值；boolean 換成 false；可以沒有值的先換成沒有值。整輪都沒有變化時停下來，那時每一種單步的縮小都不再是反例。
 */
function shrink(space: Space, start: Sample, fails: (sample: Sample) => boolean, maxSteps: number, steps: StepBudget = { left: MAX_SAMPLE_STEPS }): { shrunk: Sample, minimal: boolean } {
	let current = start
	const budget = { left: maxSteps, exhausted: false }
	const attempt = (candidate: Sample): boolean => {
		if (budget.left === 0) {
			budget.exhausted = true
			return false
		}
		budget.left--
		// 比對樣式的步數用完時，這一個和後面的都沒有檢查。
		const failed = spend(steps, () => fails(candidate))
		if (failed === undefined)
			[budget.left, budget.exhausted] = [0, true]
		if (!failed)
			return false
		current = candidate
		return true
	}
	const shrinkCell = (slot: Slot, cell: Cell, put: (value: Cell) => Sample): boolean => {
		if (cell === null)
			return false
		if (slot.optional && attempt(put(null)))
			return true
		if (slot.kind === 'boolean')
			return cell === true && attempt(put(false))
		if (slot.kind === 'enum') {
			return slot.values.slice(0, slot.values.indexOf(cell as string))
				.some(value => attempt(put(value)))
		}
		if (slot.kind === 'text') {
			return slot.pool.slice(0, slot.pool.indexOf(cell as string))
				.some(value => attempt(put(value)))
		}
		if (slot.kind === 'set') {
			// 一次拿掉一個值。
			const values = cell as readonly string[]
			return values.some(value => attempt(put(values.filter(item => item !== value))))
		}
		const value = cell as bigint
		const target = anchor(slot)
		if (value === target)
			return false
		if (attempt(put(target)))
			return true
		const step = value > target ? 1n : -1n
		if (value - step === target || !attempt(put(value - step)))
			return false
		// `low` 不是反例、`high` 是反例，兩者之間二分，停在相鄰的兩格。
		let low = target
		let high = value - step
		while (high - low !== step && !budget.exhausted) {
			const middle = low + (high - low) / 2n
			if (attempt(put(middle)))
				high = middle
			else
				low = middle
		}
		return true
	}
	let changed = true
	while (changed && !budget.exhausted) {
		changed = false
		for (const [name, slot] of space) {
			if (slot.kind !== 'list') {
				changed = shrinkCell(slot, current.get(name) as Cell, value => new Map(current)
					.set(name, value)) || changed
				continue
			}
			const rows = (): readonly Row[] => current.get(name) as readonly Row[]
			if (rows().length > 0 && attempt(new Map(current)
				.set(name, []))) {
				changed = true
			}
			for (let index = 0; index < rows().length;) {
				if (attempt(new Map(current)
					.set(name, rows()
						.filter((_, position) => position !== index)))) {
					changed = true
				}
				else {
					index++
				}
			}
			for (let index = 0; index < rows().length; index++) {
				for (const [field, fieldSlot] of slot.fields) {
					const put = (value: Cell): Sample => new Map(current)
						.set(name, rows()
							.map((row, position) => position === index ? { ...row, [field]: value } : row))
					changed = shrinkCell(fieldSlot, rows()[index]![field]!, put) || changed
				}
			}
		}
	}
	return { shrunk: current, minimal: !budget.exhausted }
}

interface Settings { readonly seed: string | undefined, readonly samples: number, readonly shrinkSteps: number, readonly thresholds: readonly string[] }

function readSettings(options: ExpressionSamplingOptions): Settings {
	const settings = { ...DEFAULT_EXPRESSION_SAMPLING, ...options }
	for (const key of ['samples', 'shrinkSteps'] as const) {
		if (!Number.isSafeInteger(settings[key]) || settings[key] < 0)
			throw new RangeError(`Invalid expression sampling option: ${key}.`)
	}
	if (settings.seed !== undefined && typeof settings.seed !== 'string')
		throw new RangeError('Invalid expression sampling option: seed.')
	const thresholds = settings.thresholds ?? []
	if (!Array.isArray(thresholds) || thresholds.some(item => typeof item !== 'string' || !NUMBER.test(item)))
		throw new RangeError('Invalid expression sampling option: thresholds.')
	return { seed: settings.seed, samples: settings.samples, shrinkSteps: settings.shrinkSteps, thresholds }
}

/** 縮小一個已知的反例，回傳縮小後的輸入和它的第二組輸入。比對樣式的步數用完時停在目前最小的，`minimal` 是 false。 */
function minimized(handle: ValidatedExpressionDefinition, target: ClaimTarget, space: Space, start: Sample, settings: Settings): { inputs: ExpressionInputs, followUp?: ExpressionInputs, minimal: boolean } {
	const { shrunk, minimal } = shrink(space, start, candidate => checkClaim(handle, target, inputsOf(space, candidate)).outcome === 'counterexample', settings.shrinkSteps)
	const inputs = inputsOf(space, shrunk)
	const { followUp } = checkClaim(handle, target, inputs)
	return { inputs, ...(followUp ? { followUp } : {}), minimal }
}

function plan(compiled: CompiledExpression, target: ClaimTarget, settings: Settings): { space: Space, samples: Generator<Sample> } {
	const space = spaceOf(compiled, claimNouns(compiled, target), settings.thresholds)
	// 主張也算進種子：同一份定義的不同主張用不同的樣本。
	const random = generator(`${settings.seed ?? stable(compiled.definition)}\n${stable(target)}`)
	return { space, samples: repairedSamples(space, samplesOf(space, random, settings.samples)) }
}

/** 每個樣本都修成符合參照完整性的輸入。 */
function* repairedSamples(space: Space, samples: Generator<Sample>): Generator<Sample> {
	for (const sample of samples)
		yield repaired(space, sample)
}

/**
 * 內部用：一個主張用到的名詞的樣本，一次拿一組，順序和抽樣檢查的相同。分支的分析也用它（主張寫成那個公式或 Predicate 的
 * `defined`）。
 */
export function inputStream(compiled: CompiledExpression, target: ClaimTarget, options: ExpressionSamplingOptions): { readonly samples: number, readonly next: () => ExpressionInputs } {
	const settings = readSettings(options)
	const { space, samples } = plan(compiled, target, settings)
	return { samples: settings.samples, next: () => inputsOf(space, samples.next().value as Sample) }
}

/**
 * 內部用：把一組合法的輸入縮到局部最小，`fails` 是「還是要找的那種輸入」。mutant 的見證用它（主張寫成那個公式或 Predicate
 * 的 `defined`，只是用來決定有哪些名詞）。`steps` 是還可以比對幾步樣式。
 */
export function shrinkInputs(compiled: CompiledExpression, target: ClaimTarget, inputs: ExpressionInputs, fails: (inputs: ExpressionInputs) => boolean, options: ExpressionSamplingOptions, steps: StepBudget): { inputs: ExpressionInputs, minimal: boolean } {
	const settings = readSettings(options)
	const space = spaceOf(compiled, claimNouns(compiled, target), settings.thresholds)
	const { shrunk, minimal } = shrink(space, sampleOf(space, inputs), candidate => fails(inputsOf(space, candidate)), settings.shrinkSteps, steps)
	return { inputs: inputsOf(space, shrunk), minimal }
}

/** 抽樣會檢查的輸入，依序列出。不從套件的入口匯出：測試用它看產生器的順序和偏向。 */
export function sampleInputs(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions = {}): ExpressionInputs[] {
	const compiled = getCompiled(handle)!
	const stream = inputStream(compiled, readClaim(compiled, claim) as ClaimTarget, options)
	return Array.from({ length: stream.samples }, () => stream.next())
}

/** 一組輸入修成符合參照完整性之後的樣子（D467 (2)）。不從套件的入口匯出：測試用它看修的規則。 */
export function repairInputs(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, inputs: ExpressionInputs): ExpressionInputs {
	const compiled = getCompiled(handle)!
	const space = spaceOf(compiled, claimNouns(compiled, readClaim(compiled, claim) as ClaimTarget), readSettings({}).thresholds)
	return inputsOf(space, repaired(space, sampleOf(space, inputs)))
}

function run(handle: ValidatedExpressionDefinition, compiled: CompiledExpression, target: ClaimTarget, settings: Settings): ExpressionSampleResult {
	const { space, samples } = plan(compiled, target, settings)
	const counts: ExpressionSampleCounts = { samples: 0, checked: 0, unmet: 0, discarded: 0, failed: 0, limited: 0 }
	const subject = target.property !== undefined ? ['properties', target.property] : target.formula !== undefined ? ['formulas', target.formula] : ['predicates', target.predicate!]
	const steps: StepBudget = { left: MAX_SAMPLE_STEPS }
	let limit: ExpressionDiagnostic | undefined
	while (counts.samples < settings.samples) {
		const candidate = samples.next().value as Sample
		const check = spend(steps, () => checkClaim(handle, target, inputsOf(space, candidate)))
		if (!check)
			return { status: 'incomplete', reason: 'budget', counts, diagnostics: [diagnostic('SAMPLE_LIMIT', subject, `Matching the patterns took more than ${MAX_SAMPLE_STEPS} steps, so only ${counts.samples} of ${settings.samples} samples were checked`, 'incomplete')] }
		counts.samples++
		if (check.outcome === 'counterexample') {
			counts.checked++
			return { status: 'counterexample', ...minimized(handle, target, space, candidate, settings), counts }
		}
		if (check.outcome === 'holds') {
			counts.checked++
			continue
		}
		counts[check.outcome]++
		if (check.outcome === 'limited')
			limit ??= check.diagnostic
	}
	// 「求值不會失敗」的主張碰到求值的上限時不能算通過：上限不在主張的範圍裡，這個樣本沒有檢查到（D395）。
	if ((target.kind === 'defined' || target.kind === 'given') && limit)
		return { status: 'incomplete', reason: 'limit', counts, diagnostics: [limit] }
	if (counts.checked === 0) {
		const message = `No sample reached the claim: ${counts.unmet} unmet, ${counts.discarded} discarded, ${counts.failed} failed, ${counts.limited} over the evaluation limits`
		return { status: 'incomplete', reason: 'no-samples', counts, diagnostics: [diagnostic('SAMPLE_LIMIT', subject, message, 'incomplete')] }
	}
	return { status: 'passed', counts }
}

/**
 * 抽樣檢查一個主張（寫法和 `proveExpression` 的主張相同）。樣本是主張用到的名詞的合法輸入，偏向範圍的兩端和定義裡的
 * 門檻兩側；找到反例時縮到局部最小。同一份定義、主張和設定，結果一定相同。
 */
export function sampleExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions = {}): ExpressionSampleResult {
	const settings = readSettings(options)
	const compiled = getCompiled(handle)
	if (!compiled)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Sampling requires a validated definition')] }
	const target = readClaim(compiled, claim)
	if ('code' in target)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [target] }
	return run(handle, compiled, target, settings)
}

/**
 * 檢查一個主張：先證明；證明層找到反例就縮小後回報；證不出時抽樣（D347 第 4 點：證得出的是證明，否則是抽樣通過）。
 * `limits` 是證明的預算，其餘是抽樣的設定。
 */
export function checkExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions & { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionCheckResult {
	const { limits, ...sampling } = options
	const settings = readSettings(sampling)
	const budget = limits === undefined ? {} : { limits }
	const proof = proveExpression(handle, claim, budget)
	if (proof.status === 'incomplete' && proof.reason === 'invalid')
		return { status: 'incomplete', reason: 'invalid', diagnostics: proof.diagnostics }
	const compiled = getCompiled(handle)!
	const target = readClaim(compiled, claim) as ClaimTarget
	// 主張是性質、而且證明了它檢查不到任何輸入時的結果（D360 第 2 點、D361）；不是性質或證不出來時沒有。
	const vacuous = (): ExpressionCheckResult | undefined => {
		if (target.kind !== 'property')
			return undefined
		const nothing = proveExpression(handle, { kind: 'vacuous', property: target.property! }, budget)
		return nothing.status === 'proved' ? { status: 'incomplete', reason: 'vacuous', method: nothing.method } : undefined
	}
	// 什麼都檢查不到的性質也證得出來（沒有輸入可以反駁），這時不能回報成證明。
	if (proof.status === 'proved')
		return vacuous() ?? proof
	if (proof.status === 'counterexample') {
		const space = spaceOf(compiled, claimNouns(compiled, target), settings.thresholds)
		return { status: 'counterexample', found: 'proof', ...minimized(handle, target, space, sampleOf(space, proof.inputs), settings) }
	}
	const unproved = { reason: proof.reason, diagnostics: proof.diagnostics }
	const result = run(handle, compiled, target, settings)
	if (result.status === 'counterexample')
		return { ...result, found: 'sample' }
	if (result.status === 'passed')
		return { status: 'sampled', proof: unproved, counts: result.counts }
	// 沒有樣本檢查到性質：證得出它本來就檢查不到任何輸入時，回報那個證明，不是「樣本不夠」。
	return (result.reason === 'no-samples' ? vacuous() : undefined) ?? { ...result, proof: unproved }
}
