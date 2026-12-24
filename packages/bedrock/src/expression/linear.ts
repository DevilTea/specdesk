// 把運算式翻成整數線性公式（D345 第 2、3 點）。十進位乘上 10^scale 變成整數；每個名詞是一個整數變數，上下界來自型別的範圍。
// 在片段裡的有：加、減、乘以常數、除以常數加捨入、round、min、max、比較、if、有 `maxItems` 的 list 上的 sum 和 where。
// 變數相乘、除以變數和沒有 `maxItems` 的 list 不在片段裡，丟 `Unsupported`。
// duration、instant 是數值（秒數，D465）。集合拆成每個 enum 值一個 0/1 的變數，集合的運算逐值變成 boolean 的組合，`count` 是
// 這些 0/1 值的加總（D466）。text 是不透明的值（D467 (1)）：當成 enum，可能的值是定義裡的 text 字面值，加上每個 text 變數各
// 一個和字面值都不同的值（內部的標記字串撞到字面值時跳過），所以變數之間、變數和字面值之間的相等關係都表示得出來。兩邊都是
// 同一份值的清單上的變數（名詞和欄位的 enum、可能的值相同的 text）時，相等就是兩個變數相等，不逐值拆情況。定義用到樣式、
// `foldCase` 或文字的先後時（D497），text 改由 linear-text.ts 翻。
//
// 每個運算式翻成兩樣東西：
// - 值：數值是「整數線性式 / 10^scale」，boolean 是成立的條件，enum 是每個值成立的條件。
// - `ok`：求值成功的條件，照求值器的順序（`if` 只算選到的那一支，`all`、`any`、`in` 會短路；引用的公式超出宣告的範圍、
//   除以 0 是失敗）。
// 捨入、min、max、if 和 sum 的每一筆用輔助變數表示，輔助變數的定義放在 `constraints`。定義對每一組輸入都有解（即使求值會
// 失敗），所以不會排除任何輸入；輔助變數的上下界來自 `raw` 的區間分析。
import type { IntegerVariable, Linear, LinearFormula } from '../core/linear-integer'
import type { SourcePath } from '../core/types'
import type { CompiledExpression } from './definition'
import type { ListFormula, ListPart, Reach } from './lists'
import type { CellRange, ListRange, NumberRange, RangeAnalysis, ValueRange } from './ranges'
import type { ExpressionCollect, ExpressionInputs, ExpressionInputScalar, ExpressionListSource, ExpressionNode, ExpressionPairing, ExpressionPredicate, ExpressionRoundingMode, ExpressionScalarType, ExpressionWithinItem } from './types'
import { canonicalDecimal, ceilUnits, floorUnits, fromUnits, toUnits } from '../core/lattice'
import { addLinear, allOf, anyOf, conjunction, constantLinear, disjunction, equalTo, extent, FALSE, isFalse, isTrue, lessOrEqual, lessThan, negate, scaleLinear, splitLast, TRUE, variableLinear } from '../core/linear-integer'
import { ceilDivide, floorDivide, gcdOf } from '../core/rational'
import { divide, exact } from './arithmetic'
import { fitsText, MAX_TEXT_MARKERS, textModel, textUseOf } from './linear-text'
import { bare, cellType, entering, groupedByOwner, identityOf, isIdentity, isOrdered, itemLimit, listFormulaOf, listType, mayRepeatIdentity, neverTies, orderKeyOf, OWNER, partKeepsIdentity, partNeverTies, placedLast, readFrom, readsOrder, sameForAll, scalarFields, SINGLE, tiesByPlace } from './lists'
import { limitedMatcher } from './pattern'
import { listName, notLowered, onlyIfOf } from './records'
import { isNumericType, latticeOf, numericBound, numericLiteral, secondsOf, shownNumber, timeOf } from './time'

export type UnsupportedReason = 'nonlinear' | 'unbounded-list' | 'budget'

/** 翻不出來：`reason` 是原因，`path` 是定義裡的位置。 */
/** 一次證明裡，定義的 text 字面值和樣式最多比對幾步；超過時證明沒有完成。 */
const MAX_LITERAL_STEPS = 2_000_000

export class Unsupported extends Error {
	constructor(readonly reason: UnsupportedReason, readonly path: SourcePath, message: string) {
		super(message)
	}
}

type Fields = Readonly<Record<string, ExpressionScalarType>>
interface NumberSymbol { readonly kind: 'number', readonly linear: Linear, readonly scale: number }
interface TruthSymbol { readonly kind: 'boolean', readonly truth: LinearFormula }
/** 展開出來的定義裡，公式的條件裡面一個「或」超過這個大小就用一個變數代表。 */
const MAX_REPEATED_SIZE = 32
const sizes = new WeakMap<LinearFormula, number>()
function sizeOf(formula: LinearFormula): number {
	if (formula.kind !== 'and' && formula.kind !== 'or')
		return 1
	const known = sizes.get(formula) ?? formula.args.reduce((sum, arg) => sum + sizeOf(arg), 1)
	sizes.set(formula, known)
	return known
}
/** 攤平的條件，同一個只留一份。 */
function once(formulas: readonly LinearFormula[]): readonly LinearFormula[] {
	return [...new Set(formulas.flatMap(item => item.kind === 'and' && item.args.length > 0 ? item.args : [item]))]
}

/**
 * enum（和當成 enum 的 text）：每個值成立的條件。`variable` 只在值直接是一個名詞或欄位的變數時有：變數的值是 `values` 裡的位置，
 * 剛好涵蓋變數的範圍（{@link symbolOf} 建的）。
 */
interface EnumSymbol { readonly kind: 'enum', readonly cases: readonly { readonly when: LinearFormula, readonly value: string }[], readonly variable?: { readonly index: number, readonly values: readonly string[] } }
/** 集合：每個可能放進去的值放進去的條件；沒列的值一定不在裡面。 */
/**
 * 集合：每個可能放進去的值是一個 0/1 的線性式（1 是在集合裡）。聯集、交集、差集用精確的線性限制定義新的 0/1 變數，不用
 * 析取，所以逐值的運算和 `count`、`subset`、`isEmpty` 不會讓證明分成很多種情況。
 */
interface SetSymbol { readonly kind: 'set', readonly members: ReadonlyMap<string, Linear> }
type Symbolic = NumberSymbol | TruthSymbol | EnumSymbol | SetSymbol
/**
 * `present` 是求值成功時有值的條件（D498 (1)），沒有值時 `value` 沒有意義；`value` 只有一定沒有值的運算式（`{ absent: true }`）沒有。沒有值不算求值失敗，拿來算
 * （{@link Operand}）才算。
 */
interface Encoded { readonly value: Symbolic | undefined, readonly ok: LinearFormula, readonly present: LinearFormula }
/** 運算元：沒有值時求值失敗，所以 `ok` 包括有值。 */
interface Operand<T = Symbolic> { readonly value: T, readonly ok: LinearFormula }
/** 清單公式的一筆的一個欄位：來源那一筆算出來的 `of`，這一筆存在（留下來）時才有意義。 */
interface Cell { readonly value: Symbolic, readonly present: LinearFormula, readonly ok: LinearFormula }
/**
 * 逐筆求值時的一筆：list 名詞、欄位的值的型別（ref 是對方識別欄位的型別）、變數，以及「這一筆存在」的 0/1 變數。
 *
 * 清單公式的一筆是來源的一筆，`present` 是有沒有留下來：存在的筆不一定排在前面，位置要看 `place`；欄位讀 `cells`，沒有自己的變數。
 */
interface Slot {
	readonly cells?: Readonly<Record<string, Cell>>
	/** 清單公式的一筆排在結果的第幾筆，從 0 起算；沒有留下來的是範圍裡的某個值。用到才建。 */
	readonly place?: () => Linear
	readonly list: string
	/** 接成一份的清單：這一筆屬於外面那一層的哪一筆。 */
	readonly owner?: Slot
	/** 在它自己的那一份裡是第幾筆，從 0 起算。存在的筆排在前面，所以就是輸入裡的位置。 */
	readonly position: number
	readonly fields: Fields
	readonly variables: Readonly<Record<string, number>>
	readonly present: number
	/** `optional` 的欄位有沒有值的 0/1 變數（D498 (1)）；沒列的欄位一定有值。 */
	readonly given: Readonly<Record<string, number>>
}

export interface EncodedFormula {
	readonly value: Symbolic
	/** 有值的條件；只有 `optional` 的公式會沒有值（D498 (1)）。 */
	readonly present: LinearFormula
	/** 運算式本身求值成功（不是 `optional` 的公式要有值）。 */
	readonly bodyOk: LinearFormula
	/** 值在宣告的範圍裡，或沒有值。 */
	readonly inRange: LinearFormula
	/** 公式求值成功：運算式成功，而且值在宣告的範圍裡。 */
	readonly ok: LinearFormula
}
export interface EncodedPredicate {
	readonly truth: LinearFormula
	readonly ok: LinearFormula
}

export interface Encoding {
	readonly variables: readonly IntegerVariable[]
	/** 輔助變數的定義和 list 的筆數編碼；每一條都要成立。 */
	readonly constraints: readonly LinearFormula[]
	readonly formulas: ReadonlyMap<string, EncodedFormula>
	readonly predicates: ReadonlyMap<string, EncodedPredicate>
	/** 把一組解換回名詞的輸入；數值寫成正規的十進位字串（D369）。 */
	readonly inputs: (model: readonly bigint[]) => ExpressionInputs
	/**
	 * 反過來：一組合法的輸入（有翻到的每個名詞）對應的名詞變數的值，用來核對限制有沒有排除它。沒有值的位置和 list 裡不存在的筆不限制；輔助變數不列。
	 */
	readonly known: (inputs: ExpressionInputs) => ReadonlyMap<number, bigint>
	/** 有逐筆的運算放在另一個裡面，或有 `collect`：用另一種拆法解（{@link solveIntegerFormula} 的 `focused`）。 */
	readonly nested: boolean
	/** 有運算式看清單的順序（{@link readsOrder}），或有 `collect`：名詞定下來之後還有很多要推，核對證明要用的工作量多，算進主張的預算（proof-audit.ts）。 */
	readonly costly: boolean
}

/** 運算式裡有沒有逐筆的運算放在另一個裡面，或有 `collect`（每一筆都要和其他的比）。 */
function nestedIn(value: unknown, inside = false): boolean {
	if (typeof value !== 'object' || value === null)
		return false
	const operator = 'op' in value && 'list' in value
	return (operator && (inside || value.op === 'collect')) || Object.values(value)
		.some(item => nestedIn(item, inside || operator))
}

/** 運算式裡的每個 `collect`。 */
function collectsIn(value: unknown): readonly ExpressionCollect[] {
	if (typeof value !== 'object' || value === null)
		return []
	return [...('op' in value && value.op === 'collect' ? [value as ExpressionCollect] : []), ...Object.values(value)
		.flatMap(collectsIn)]
}

/** 一份清單存在的筆照 `field`（數值）嚴格排好了：`step` 是 1 時由小到大，-1 時由大到小。 */
interface Sorted { readonly field: string, readonly step: 1 | -1 }
/** `collect` 的一層排序：`keys` 是每一筆的值，方向已經換成由小到大。`unique` 是存在的筆的值一定不同。 */
interface Layer { readonly scale: number, readonly keys: readonly Linear[], readonly unique?: boolean }

/** `collect` 選到的：`any` 是有沒有一筆符合；`first` 是每一筆是不是並列第一，都是 0/1；`best` 是每一層排序最前面的值（`desc` 的是負的）。 */
interface Selected { readonly any: Linear, readonly items: readonly Reach<Slot>[], readonly first: readonly Linear[], readonly best: readonly { readonly linear: Linear, readonly scale: number }[], readonly ok: LinearFormula }

const TEN = 10n

function scaleOf(type: ExpressionScalarType): number {
	return isNumericType(type) ? latticeOf(type) : 0
}

const ZERO = constantLinear(0n)
const ONE = constantLinear(1n)

/** 值在不在集合裡的 0/1 線性式；不可能放進去的值是 0。 */
function member(set: SetSymbol, value: string): Linear {
	return set.members.get(value) ?? ZERO
}

/** 一份 list 展開幾筆：`maxItems` 和限定的大小比較小的那個；兩個都沒有時展開不了。 */
function listSize(maxItems: number | undefined, size: number | undefined): number | undefined {
	return maxItems === undefined || size === undefined ? maxItems ?? size : Math.min(maxItems, size)
}

/** 0/1 的線性式是 1。 */
function inSet(bit: Linear): LinearFormula {
	return lessOrEqual(ONE, bit)
}

/** 常數的 0/1 線性式的值；不是常數時是 undefined。 */
function constantBit(bit: Linear): bigint | undefined {
	return bit.terms.size === 0 ? bit.constant : undefined
}

/** 定義裡出現的 text 字面值（呼叫端排序）。 */
function textLiterals(value: unknown, into: Set<string>): Set<string> {
	if (typeof value !== 'object' || value === null)
		return into
	const node = value as Record<string, unknown>
	if (node.type === 'text' && typeof node.value === 'string')
		into.add(node.value)
	for (const item of Object.values(node))
		textLiterals(item, into)
	return into
}

function aligned(a: NumberSymbol, b: NumberSymbol): [Linear, Linear, number] {
	const scale = Math.max(a.scale, b.scale)
	return [scaleLinear(a.linear, TEN ** BigInt(scale - a.scale)), scaleLinear(b.linear, TEN ** BigInt(scale - b.scale)), scale]
}

function within(linear: Linear, min: bigint, max: bigint): LinearFormula {
	return allOf(lessOrEqual(constantLinear(min), linear), lessOrEqual(linear, constantLinear(max)))
}

function same(a: Symbolic, b: Symbolic): LinearFormula {
	if (a.kind === 'number') {
		const [x, y] = aligned(a, b as NumberSymbol)
		return equalTo(x, y)
	}
	if (a.kind === 'boolean') {
		const other = (b as TruthSymbol).truth
		return anyOf(allOf(a.truth, other), allOf(negate(a.truth), negate(other)))
	}
	// 集合沒有直接的比較（型別檢查），但是並列的幾筆 `of` 一不一樣要逐值比（清單公式）。
	if (a.kind === 'set') {
		const other = b as SetSymbol
		return conjunction([...new Set([...a.members.keys(), ...other.members.keys()])].map(value => equalTo(member(a, value), member(other, value))))
	}
	// 剩下 enum 和當成 enum 的 text。
	return disjunction((a as EnumSymbol).cases.flatMap(x => (b as EnumSymbol).cases.filter(y => x.value === y.value)
		.map(y => allOf(x.when, y.when))))
}

function different(a: Symbolic, b: Symbolic): LinearFormula {
	if (a.kind === 'number')
		return negate(same(a, b))
	if (a.kind === 'boolean') {
		const other = (b as TruthSymbol).truth
		return anyOf(allOf(a.truth, negate(other)), allOf(negate(a.truth), other))
	}
	return disjunction((a as EnumSymbol).cases.flatMap(x => (b as EnumSymbol).cases.filter(y => x.value !== y.value)
		.map(y => allOf(x.when, y.when))))
}

/** 條件成立時是 `then`、不成立時是 `otherwise`；兩邊相同時就是它，不留下「c 或非 c」。 */
function choose(condition: LinearFormula, then: LinearFormula, otherwise: LinearFormula): LinearFormula {
	if ((isTrue(then) && isTrue(otherwise)) || (isFalse(then) && isFalse(otherwise)))
		return then
	return anyOf(allOf(condition, then), allOf(negate(condition), otherwise))
}

/**
 * 把 `targets` 列的公式和 Predicate、連同它們依賴的定義翻成整數線性公式。`raw` 是 `raw` 模式的區間分析；`maxVariables` 是
 * 變數（名詞、list 的每一筆和輔助變數）的上限；`maxSize` 是巢狀的逐筆運算展開幾次的上限（筆數相乘，變數的上限擋不到）。超過時丟 `Unsupported('budget')`。
 *
 * `bounded` 給了的話，不在裡面的 text 公式只檢查字面值，和字面值都不同的文字一律當成放得進宣告的型別：會多看一些其實求值失敗的輸入，所以只能用在
 * 問題只問這些公式「求值成功」的時候，而且只有證得出來的結論算數。
 *
 * `size` 給了的話，每份 list 只看最多 `size` 筆的輸入（限定大小，bounded-proof.ts）；沒有 `maxItems` 的 list 也展開得了。
 */
export function encodeExpression(compiled: CompiledExpression, raw: RangeAnalysis, targets: { readonly formulas: readonly string[], readonly predicates: readonly string[] }, { maxVariables, maxSize }: { readonly maxVariables: number, readonly maxSize: number }, bounded?: ReadonlySet<string>, size?: number): Encoding {
	const { definition, dependencies } = compiled
	const variables: IntegerVariable[] = []
	const constraints: LinearFormula[] = []
	const formulas = new Map<string, EncodedFormula>()
	const predicates = new Map<string, EncodedPredicate>()
	const scalars = new Map<string, { readonly type: ExpressionScalarType, readonly variable: number, readonly given?: number }>()
	const lists = new Map<string, { readonly fields: Fields, readonly slots: readonly Slot[] }>()
	/** 清單公式的每一筆；不是輸入，不在 `lists` 裡。 */
	const derived = new Map<string, { readonly slots: readonly Slot[], readonly sorted?: Sorted }>()
	// 用到的名詞照名稱的順序建變數，同一份定義每次編出來的變數編號都一樣。
	const needed = new Set<string>()
	const keys = new Set<string>()
	for (const [kind, names] of [['formula', targets.formulas], ['predicate', targets.predicates]] as const) {
		for (const name of names) {
			const entry = dependencies[kind === 'formula' ? 'formulas' : 'predicates'][name]!
			keys.add(`${kind}:${name}`)
			entry.transitiveNouns.forEach(noun => needed.add(noun))
			entry.transitiveFormulas.forEach(dependency => keys.add(`formula:${dependency}`))
			entry.transitivePredicates.forEach(dependency => keys.add(`predicate:${dependency}`))
		}
	}
	const nested = [...keys].some((key) => {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		return nestedIn(kind === 'formula' ? definition.formulas![name]!.expression : definition.predicates![name]!.predicate)
	})
	const orderRead = [...keys].some((key) => {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		return readsOrder(kind === 'formula' ? definition.formulas![name]!.expression : definition.predicates![name]!.predicate)
	})
	const collects = [...keys].flatMap((key) => {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		return collectsIn(kind === 'formula' ? definition.formulas![name]!.expression : definition.predicates![name]!.predicate)
	})
	/** 清單公式的一份沒有 `limit`、型別也沒有 `ordered`：留下哪幾筆和順序無關，順序也不是結果的一部分。 */
	const unordered = new Set([...keys].flatMap((key) => {
		const list = key.startsWith('formula:') ? listFormulaOf(definition, key.slice('formula:'.length)) : undefined
		return list && !list.type.ordered
			? list.parts.filter(({ node }) => node.limit === undefined)
					.map(({ node }) => node as ExpressionCollect)
			: []
	}))
	/** 有 `collect` 平手時照位置選的清單。 */
	const placed = new Set(collects.filter(node => !unordered.has(node) && tiesByPlace(listType(definition, listName(node.list))!, node))
		.map(node => listName(node.list)))
	/** 這份清單的筆可以照識別值排（{@link increasing}）：結果和順序無關。有宣告 `ordered`、而且這次翻的有讀位置的不行；有 `collect` 平手時照位置選的也不行，只看它讀的那一份。 */
	const sortable = (name: string): boolean => !placed.has(name) && (!orderRead || !isOrdered(listType(definition, name)!))
	// text 可能的值：字面值，加上每個 text 變數各一個不同的值（`others`，換回輸入時是不和字面值重複的字串）。
	const textUse = textUseOf(compiled, raw, new Set(Object.keys(definition.formulas ?? {})
		.filter(name => keys.has(`formula:${name}`) && (!bounded || bounded.has(name)))))
	// 有長度、樣式這些限制時只算用到的公式和 Predicate 裡的：其他的字面值不影響結論，只會讓每個變數的值變多。
	const matcher = limitedMatcher(MAX_LITERAL_STEPS)
	const literalTexts = [...textLiterals(textUse
		? [...keys].map((key) => {
				const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
				return kind === 'formula' ? definition.formulas![name] : definition.predicates![name]
			})
		: definition, new Set())].sort()
	const others: string[] = []
	// 標記用的字串要和每個字面值都不同（字面值可以是任何一行文字，包括 `\u0000` 開頭的），撞到時跳過。
	let nextOther = 0
	const otherText = (): string => {
		for (;;) {
			const text = `\u0000${nextOther++}`
			if (!literalTexts.includes(text))
				return text
		}
	}

	/** 一個 text 型別可能的值：放得進 `maxLength` 的字面值，加上所有變數各自的值。 */
	function textValues(type: Extract<ExpressionScalarType, { type: 'text' }>): readonly string[] {
		return [...literalTexts.filter(value => type.maxLength === undefined || [...value].length <= type.maxLength), ...others]
	}

	/** 用到樣式、`foldCase` 或文字的先後，或有公式可能超過 `maxLength` 時才有；「其他的值」數好之後才建得出來。 */
	let texts: ReturnType<typeof textModel> | undefined
	/** 目前建了幾個純量的 text 名詞。 */
	let singles = 0

	function fresh(bounds: IntegerVariable, path: SourcePath): number {
		if (variables.length >= maxVariables)
			throw new Unsupported('budget', path, `The proof needs more than ${maxVariables} variables`)
		variables.push(bounds)
		return variables.length - 1
	}

	/** 一個純量的變數；集合是每個值一個 0/1 的變數，回傳第一個的編號，其餘緊接在後面。`single` 是純量名詞（不是 list 的某一筆）。 */
	function scalarVariable(type: ExpressionScalarType, path: SourcePath, single = false): number {
		if (type.type === 'boolean')
			return fresh({ min: 0n, max: 1n }, path)
		if (type.type === 'enum')
			return fresh({ min: 0n, max: BigInt(type.values.length - 1) }, path)
		if (type.type === 'text') {
			const count = (texts ? texts.valuesOf(type) : textValues(type)).length
			// 標記可以互換：第 k 個純量名詞只用前 k 個標記，不會漏掉任何一種「哪些相同、哪些不同」，情況少很多。
			const spare = texts && single ? others.length - ++singles : 0
			const variable = fresh({ min: 0n, max: BigInt(count - 1 - spare) }, path)
			texts?.declare(type, variable, single)
			return variable
		}
		if (type.type === 'set') {
			const first = variables.length
			type.values.forEach(() => fresh({ min: 0n, max: 1n }, path))
			return first
		}
		const scale = scaleOf(type)
		const min = numericBound(type, 'min')
		const max = numericBound(type, 'max')
		return fresh({
			...(min === undefined ? {} : { min: ceilUnits(min, scale) }),
			...(max === undefined ? {} : { max: floorUnits(max, scale) }),
		}, path)
	}

	function symbolOf(type: ExpressionScalarType, variable: number): Symbolic {
		const linear = variableLinear(variable)
		if (type.type === 'boolean')
			return { kind: 'boolean', truth: lessOrEqual(constantLinear(1n), linear) }
		if (type.type === 'text' && texts)
			return { kind: 'enum', ...texts.symbolFor(variable, texts.valuesOf(type)) }
		if (type.type === 'enum' || type.type === 'text') {
			const values = type.type === 'enum' ? type.values : textValues(type)
			return { kind: 'enum', cases: values.map((value, index) => ({ when: equalTo(linear, constantLinear(BigInt(index))), value })), variable: { index: variable, values } }
		}
		if (type.type === 'set')
			return { kind: 'set', members: new Map(type.values.map((value, index) => [value, variableLinear(variable + index)])) }
		return { kind: 'number', linear, scale: scaleOf(type) }
	}

	/**
	 * 兩個集合逐值組合：結果可能放進去的值是兩邊的聯集。一邊是常數時直接化簡，否則每個值一個新的 0/1 變數，用線性限制
	 * 精確定義（兩邊都是 0 或 1 時，限制只留下正確的那個值）。
	 */
	function combined(op: 'union' | 'intersect' | 'difference', a: SetSymbol, b: SetSymbol, path: SourcePath): SetSymbol {
		const values = [...new Set([...a.members.keys(), ...b.members.keys()])]
		return { kind: 'set', members: new Map(values.map(value => [value, combineBits(op, member(a, value), member(b, value), path)])) }
	}

	/**
	 * 兩邊都是同一份值的清單上的變數時，值相同就是變數相同：一條線性等式。逐值的析取在三個以上的變數互相比較時（例如遞移律）
	 * 會分成太多種情況，等式不會。其他情況回傳 undefined，照逐值的寫法。
	 */
	function sameVariable(a: Symbolic, b: Symbolic): LinearFormula | undefined {
		// 只有 enum 的符號有 `variable`。
		const x = (a as Partial<EnumSymbol>).variable
		const y = (b as Partial<EnumSymbol>).variable
		if (!x || !y || JSON.stringify(x.values) !== JSON.stringify(y.values))
			return undefined
		return equalTo(variableLinear(x.index), variableLinear(y.index))
	}

	/** enum 變數的 one-hot（變數 → 每個值的 0/1 變數），用到時才建。 */
	const channels = new Map<number, readonly Linear[]>()

	/**
	 * enum 的值每一種情況都是「同一個變數等於某個整數」時（名詞和欄位的 enum），回傳每個值對應的 0/1 變數：剛好一個是 1，
	 * 而且就是變數的值。`contains` 用它寫成線性的式子，否定時不必對每個值拆「小於或大於」兩種情況。其他情況回傳 undefined。
	 */
	function oneHot(cases: EnumSymbol['cases'], path: SourcePath): ReadonlyMap<string, Linear> | undefined {
		let variable: number | undefined
		const indices: (readonly [string, bigint])[] = []
		for (const { when, value } of cases) {
			if (when.kind !== 'eq' || when.linear.terms.size !== 1)
				return undefined
			const [index, coefficient] = [...when.linear.terms][0]!
			if (coefficient !== 1n || (variable !== undefined && index !== variable))
				return undefined
			variable = index
			indices.push([value, -when.linear.constant])
		}
		// 這種情況只來自 enum 名詞和欄位的變數（呼叫端保證至少兩種情況），變數的範圍是 0 到值的個數減 1。
		const at = variable!
		let bits = channels.get(at)
		if (!bits) {
			bits = Array.from({ length: Number(variables[at]!.max!) + 1 }, () => variableLinear(fresh({ min: 0n, max: 1n }, path)))
			constraints.push(allOf(
				equalTo(bits.reduce((sum, bit) => addLinear(sum, bit), ZERO), ONE),
				equalTo(bits.reduce((sum, bit, index) => addLinear(sum, bit, BigInt(index)), ZERO), variableLinear(at)),
			))
			channels.set(at, bits)
		}
		const found = bits
		return new Map(indices.map(([value, index]) => [value, found[Number(index)]!]))
	}

	function combineBits(op: 'union' | 'intersect' | 'difference', x: Linear, y: Linear, path: SourcePath): Linear {
		const [cx, cy] = [constantBit(x), constantBit(y)]
		if (op === 'union') {
			if (cx !== undefined || cy !== undefined)
				return cx === 1n || cy === 1n ? ONE : cx === 0n ? y : x
		}
		else if (op === 'intersect') {
			if (cx !== undefined || cy !== undefined)
				return cx === 0n || cy === 0n ? ZERO : cx === 1n ? y : x
		}
		else if (cx === 0n || cy === 1n) {
			return ZERO
		}
		else if (cy === 0n) {
			return x
		}
		else if (cx === 1n) {
			return addLinear(ONE, y, -1n)
		}
		const bit = variableLinear(fresh({ min: 0n, max: 1n }, path))
		if (op === 'union')
			constraints.push(allOf(lessOrEqual(x, bit), lessOrEqual(y, bit), lessOrEqual(bit, addLinear(x, y))))
		else if (op === 'intersect')
			constraints.push(allOf(lessOrEqual(bit, x), lessOrEqual(bit, y), lessOrEqual(addLinear(addLinear(x, y), ONE, -1n), bit)))
		else
			constraints.push(allOf(lessOrEqual(bit, x), lessOrEqual(bit, addLinear(ONE, y, -1n)), lessOrEqual(addLinear(x, y, -1n), bit)))
		return bit
	}

	/** 讀得到的每一筆的清單名稱（區間分析用）。 */
	function listsOf({ item, as, outer }: Reach<Slot>): Reach<string> {
		return entering(item.list, as === undefined ? {} : { as }, outer && listsOf(outer))
	}
	/** 巢狀的逐筆運算裡面翻了幾個：大小是每一層的筆數相乘，全部翻完才檢查公式的大小會先用完記憶體。逐值寫的（enum、text、集合）照值的個數算。 */
	let expanded = 0
	function expand(path: SourcePath, count = 1): void {
		expanded += count
		if (expanded > maxSize)
			throw new Unsupported('budget', path, `The proof needs a formula with more than ${maxSize} nodes`)
	}
	/** 逐值翻 `value` 時有幾個；直接用一個變數表示的（名詞和欄位的 enum、text）不用逐值翻。 */
	function widthOf(value: Symbolic): number {
		return value.kind === 'set' ? value.members.size : value.kind === 'enum' && !value.variable ? value.cases.length : 0
	}
	/** 兩個值相等；逐值寫的時候，巢狀的裡面照值的個數算大小。 */
	function matching(a: Symbolic, b: Symbolic, path: SourcePath, slot: Reach<Slot> | undefined): LinearFormula {
		const direct = sameVariable(a, b)
		if (direct)
			return direct
		if (slot?.outer && a.kind === 'enum')
			expand(path, Math.min(a.cases.length, (b as EnumSymbol).cases.length))
		return same(a, b)
	}
	/** 剛好一筆的清單（open-sets.ts）的那一筆：一定存在，沒有人讀它的欄位。 */
	let onlySlot: Slot | undefined
	function single(path: SourcePath): Slot {
		return onlySlot ??= { list: SINGLE, position: 0, fields: {}, variables: {}, given: {}, present: fresh({ min: 1n, max: 1n }, path) }
	}
	/** `operator` 讀的清單的每一筆；讀外面那一筆裡面的清單時，只有那一筆的那一份；有 `at` 時只有同一個位置的那一筆。 */
	function slotsOf(operator: { readonly list: ExpressionListSource, readonly within?: ExpressionWithinItem } & ExpressionPairing, path: SourcePath, outer: Reach<Slot> | undefined): readonly Slot[] {
		const name = listName(operator.list)
		const slots = name === SINGLE ? [single(path)] : (derived.get(name) ?? lists.get(name)!).slots
		const owner = operator.within && readFrom(operator.within, outer)
		// 有一邊是清單公式時位置不是固定的，每一筆都要比（{@link pairedAt}）。
		const other = operator.at === undefined ? undefined : readFrom({ of: operator.at }, outer)
		const position = other === undefined || other.place || derived.has(name) ? undefined : other.position
		const items = owner || position !== undefined ? slots.filter(item => item.owner === owner && (position === undefined || item.position === position)) : slots
		if (outer)
			expand(path, items.length)
		return items
	}
	/** 這一筆在它自己的那一份裡是第幾筆，從 0 起算。 */
	function placeOf(slot: Slot): Linear {
		return slot.place ? slot.place() : constantLinear(BigInt(slot.position))
	}
	/** `at` 的兩筆位置相同；兩邊都是固定的位置時 {@link slotsOf} 已經挑好。 */
	function pairedAt(operator: ExpressionPairing, item: Slot, outer: Reach<Slot> | undefined): LinearFormula {
		const other = operator.at === undefined ? undefined : readFrom({ of: operator.at }, outer)
		return other && (other.place || item.place) ? equalTo(placeOf(item), placeOf(other)) : TRUE
	}
	/** 讀的是清單公式時，它求不出值，逐筆的運算也求不出值；就算一筆都沒有。 */
	function sourceOk(operator: { readonly list: ExpressionListSource }): LinearFormula {
		const name = listName(operator.list)
		return derived.has(name) ? formulas.get(name)!.ok : TRUE
	}
	/** 同一個地方的同一筆是同一個物件：翻過的運算式才共用得到（{@link encodedNodes}）。 */
	const reaches = new Map<Reach<Slot> | undefined, Map<Slot, Map<string | undefined, Reach<Slot>>>>()
	function inside(slot: Slot, operator: { readonly as?: string }, outer: Reach<Slot> | undefined): Reach<Slot> {
		const slots = reaches.get(outer) ?? new Map<Slot, Map<string | undefined, Reach<Slot>>>()
		reaches.set(outer, slots)
		const known = slots.get(slot) ?? new Map<string | undefined, Reach<Slot>>()
		slots.set(slot, known)
		const reach = known.get(operator.as) ?? entering(slot, operator, outer)
		known.set(operator.as, reach)
		return reach
	}

	/** 輔助變數的上下界：這個運算式在 `raw` 分析裡的值域，換成 scale 的整數單位。 */
	function boundsOf(node: ExpressionNode, slot: Reach<Slot> | undefined, scale: number): IntegerVariable {
		const range = raw.node(node, slot && listsOf(slot)) as NumberRange
		const units = (value: { n: bigint, scale: number }, round: (n: bigint, d: bigint) => bigint): bigint =>
			scale >= value.scale ? value.n * TEN ** BigInt(scale - value.scale) : round(value.n, TEN ** BigInt(value.scale - scale))
		return {
			...(range.lower ? { min: units(range.lower, ceilDivide) } : {}),
			...(range.upper ? { max: units(range.upper, floorDivide) } : {}),
		}
	}

	/** `numerator / denominator` 照 mode 捨入成整數（`denominator` 是正的）；除不盡時用一個輔助變數表示商。 */
	function rounded(numerator: Linear, denominator: bigint, mode: ExpressionRoundingMode, bounds: IntegerVariable, path: SourcePath): Linear {
		const common = gcdOf([denominator, numerator.constant, ...numerator.terms.values()])
		const n = { terms: new Map([...numerator.terms].map(([variable, coefficient]) => [variable, coefficient / common] as const)), constant: numerator.constant / common }
		const d = denominator / common
		if (d === 1n)
			return n
		if (n.terms.size === 0)
			return constantLinear(divide({ n: n.constant, scale: 0 }, { n: d, scale: 0 }, 0, mode).n)
		const quotient = variableLinear(fresh(bounds, path))
		// 餘數 e = n − d × 商。往下取整是 0 ≤ e ≤ d − 1，往上取整是 −(d − 1) ≤ e ≤ 0。
		const remainder = addLinear(n, quotient, -d)
		const floor = within(remainder, 0n, d - 1n)
		const ceiling = within(remainder, 1n - d, 0n)
		const negative = lessOrEqual(n, constantLinear(-1n))
		const twice = scaleLinear(remainder, 2n)
		switch (mode) {
			case 'floor':
				constraints.push(floor)
				break
			case 'ceiling':
				constraints.push(ceiling)
				break
			case 'down':
				constraints.push(anyOf(allOf(negate(negative), floor), allOf(negative, ceiling)))
				break
			case 'up':
				constraints.push(anyOf(allOf(negate(negative), ceiling), allOf(negative, floor)))
				break
			case 'half-up':
				// 離商最近的整數，剛好一半時往遠離 0 的方向：非負時 −d ≤ 2e ≤ d − 1，負的時候 −d + 1 ≤ 2e ≤ d。
				constraints.push(anyOf(allOf(negate(negative), within(twice, -d, d - 1n)), allOf(negative, within(twice, 1n - d, d))))
				break
			case 'half-even': {
				// 剛好一半（2e = ±d）時商要是偶數；d 是奇數時不會剛好一半。
				const options = [within(twice, 1n - d, d - 1n)]
				if (d % 2n === 0n) {
					const half = variableLinear(fresh({
						...(bounds.min === undefined ? {} : { min: floorDivide(bounds.min, 2n) }),
						...(bounds.max === undefined ? {} : { max: ceilDivide(bounds.max, 2n) }),
					}, path))
					const even = equalTo(quotient, scaleLinear(half, 2n))
					options.push(allOf(equalTo(twice, constantLinear(-d)), even), allOf(equalTo(twice, constantLinear(d)), even))
				}
				constraints.push(disjunction(options))
				break
			}
		}
		return quotient
	}

	/** 兩個值在 `bit` 是 1 時相等：上下界都有限時寫成線性的不等式（big-M），否則拆成兩種情況。 */
	function equalWhen(bit: Linear, x: Linear, y: Linear, bounds: IntegerVariable): LinearFormula {
		if (bounds.min === undefined || bounds.max === undefined)
			return anyOf(negate(inSet(bit)), equalTo(x, y))
		const span = bounds.max - bounds.min
		// x − y + span × bit ≤ span，y − x + span × bit ≤ span：bit 是 0 時兩邊的差不超過範圍的寬度，永遠成立。
		return allOf(
			lessOrEqual(addLinear(addLinear(x, y, -1n), bit, span), constantLinear(span)),
			lessOrEqual(addLinear(addLinear(y, x, -1n), bit, span), constantLinear(span)),
		)
	}

	/** 條件只看一個 0/1 變數時，條件成立等於 1、不成立等於 0 的線性式；不是這種條件時沒有。 */
	function bitOf(condition: LinearFormula): Linear | undefined {
		if (condition.kind !== 'le' || condition.linear.terms.size !== 1)
			return undefined
		const [variable] = condition.linear.terms.keys()
		const { min, max } = variables[variable!]!
		if (min !== 0n || max !== 1n)
			return undefined
		const bit = variableLinear(variable!)
		// 0 和 1 代進去的真假決定條件是「等於 1」還是「等於 0」；兩個都成立或都不成立的不是這種條件。
		const [zero, one] = [condition.linear.constant <= 0n, condition.linear.constant + condition.linear.terms.get(variable!)! <= 0n]
		return zero === one ? undefined : one ? bit : addLinear(ONE, bit, -1n)
	}

	const equalities = new Map<string, LinearFormula>()
	/**
	 * 巢狀的逐筆運算裡的「相等」：同一對值只建一個 0/1 變數，1 是相等。每一筆配每一筆時，同一個比較會出現在很多個「或」裡，直接寫的話每一處都要重新分「等於、大於、小於」。
	 * 沒有巢狀的照舊直接寫，寫法和結果都不變。
	 */
	function shared(equal: LinearFormula, path: SourcePath): LinearFormula {
		if (equal.kind !== 'eq')
			return equal
		const terms = [...equal.linear.terms].sort(([a], [b]) => a - b)
		const sign = terms[0]![1] < 0n ? -1n : 1n
		const key = [equal.linear.constant * sign, ...terms.map(([variable, coefficient]) => `${variable}:${coefficient * sign}`)].join(' ')
		const known = equalities.get(key)
		if (known)
			return known
		const bit = variableLinear(fresh({ min: 0n, max: 1n }, path))
		const { linear } = equal
		constraints.push(
			equalAt(bit, linear, ZERO) ?? splitLast(anyOf(negate(inSet(bit)), equal)),
			splitLast(anyOf(inSet(bit), lessThan(linear, ZERO), lessThan(ZERO, linear))),
		)
		equalities.set(key, inSet(bit))
		return inSet(bit)
	}

	/** `bit` 是 1 時兩個值相等，寫成線性的不等式；差的範圍照變數的上下界算，有一邊沒有界時沒有。 */
	function equalAt(bit: Linear, a: Linear, b: Linear): LinearFormula | undefined {
		const difference = addLinear(a, b, -1n)
		const { min, max } = extent(difference, variable => variables[variable]!)
		if (min === undefined || max === undefined)
			return undefined
		// bit 是 0 時是 min ≤ a − b ≤ max，永遠成立；是 1 時兩邊都收到 0。
		const [least, most] = [min < 0n ? min : 0n, max > 0n ? max : 0n]
		return allOf(
			lessOrEqual(difference, addLinear(constantLinear(most), bit, -most)),
			lessOrEqual(addLinear(constantLinear(least), bit, -least), difference),
		)
	}

	/**
	 * 一個識別值（`value`，型別的變數範圍是 `bounds`）在 `target` 的哪一筆（D467 (2)）：每一筆一個 0/1 變數，`present` 是 1 時剛好一個是 1，
	 * 而且那一筆存在、識別值相等；`present` 是 0 時全部是 0。識別值不重複，所以對得到的那一筆是唯一的。同一個 `key` 只建一次。
	 */
	const matched = new Map<string, readonly Linear[]>()
	function matchesOf(key: string, value: Linear, bounds: IntegerVariable, target: string, present: Linear, path: SourcePath): readonly Linear[] {
		const known = matched.get(key)
		if (known)
			return known
		const identity = listType(definition, target)!.identity!
		// ref 指到的一定是名詞。
		const bits = lists.get(target)!.slots.map((slot) => {
			const bit = variableLinear(fresh({ min: 0n, max: 1n }, path))
			constraints.push(lessOrEqual(bit, variableLinear(slot.present)), equalWhen(bit, value, variableLinear(slot.variables[identity]!), bounds))
			return bit
		})
		constraints.push(equalTo(bits.reduce((sum, bit) => addLinear(sum, bit), ZERO), present))
		matched.set(key, bits)
		return bits
	}

	/**
	 * `{ field, follow }`（D467 (3)）：沿每一步的 ref 找到對方那一筆，最後一個欄位的值用新的變數表示，等於對到的那一筆的欄位（集合逐值）。
	 * 這一筆不存在時對不到任何一筆，新的變數不受限制，用到它的地方都先看這一筆存不存在。
	 */
	const copies = new Map<string, { readonly value: number, readonly given: number | undefined }>()
	/** 清單公式的一筆的 ref 欄位寫成變數。型別檢查保證它直接取自來源的 ref 或識別欄位，通常就是那一個變數；經過 `if` 的另外建一個。 */
	const pointers = new Map<Cell, { readonly variable: number, readonly given: number | undefined }>()
	function pointerOf(cell: Cell, type: ExpressionScalarType, path: SourcePath): { readonly variable: number, readonly given: number | undefined } {
		const known = pointers.get(cell)
		if (known)
			return known
		const { value } = cell
		const shape = symbolOf(type, 0)
		let variable: number | undefined
		if (value.kind === 'number')
			variable = value.linear.constant === 0n && value.linear.terms.size === 1 && [...value.linear.terms.values()][0] === 1n ? [...value.linear.terms.keys()][0] : undefined
		else if (value.kind === 'enum' && value.variable && JSON.stringify(value.variable.values) === JSON.stringify((shape as EnumSymbol).variable?.values))
			variable = value.variable.index
		// 求不出值的不一定對得到對方的一筆，和沒有值的一樣不去對；讀它的運算本來就求不出值。
		const valid = allOf(cell.present, cell.ok)
		if (variable === undefined) {
			variable = scalarVariable(type, path)
			// 沒有值時不限制，照樣有解。
			constraints.push(anyOf(negate(valid), same(symbolOf(type, variable), value)))
		}
		let given: number | undefined
		if (!isTrue(valid)) {
			given = fresh({ min: 0n, max: 1n }, path)
			const bit = inSet(variableLinear(given))
			constraints.push(anyOf(allOf(bit, valid), allOf(negate(bit), negate(valid))))
		}
		const found = { variable, given }
		pointers.set(cell, found)
		return found
	}
	function followed(node: { readonly field: string, readonly follow: readonly string[] }, path: SourcePath, slot: Slot): Encoded {
		const keys = [node.field, ...node.follow]
		const cell = slot.cells?.[node.field]
		const start = cell ? pointerOf(cell, slot.fields[node.field]!, path) : { variable: slot.variables[node.field]!, given: slot.given[node.field] }
		// 清單公式的一筆存不存在和來源的那一筆不同，不能共用。
		let current = { list: slot.list, ...start, key: cell ? `${slot.list}@${slot.position}.${node.field}` : `${slot.list}#${start.variable}` }
		/** 這一步對得到對方的一筆：這一筆存在，而且走到這裡的每個 ref 都有值（D498 (1)）。 */
		let exists = variableLinear(slot.present)
		const oks: LinearFormula[] = []
		let type = slot.fields[node.field]!
		for (const [at, next] of node.follow.entries()) {
			const target = (listType(definition, current.list)!.fields[keys[at]!] as { list: string }).list
			if (current.given !== undefined) {
				exists = combineBits('intersect', exists, variableLinear(current.given), path)
				oks.push(givenOf(current.given))
			}
			const bits = matchesOf(current.key, variableLinear(current.variable), variables[current.variable]!, target, exists, path)
			const targetSlots = lists.get(target)!
			type = targetSlots.fields[next]!
			const key = `${current.key}>${next}`
			let copy = copies.get(key)
			if (copy === undefined) {
				const created = scalarVariable(type, path)
				const width = type.type === 'set' ? type.values.length : 1
				targetSlots.slots.forEach((entry, index) => {
					for (let offset = 0; offset < width; offset++) {
						const source = entry.variables[next]! + offset
						constraints.push(equalWhen(bits[index]!, variableLinear(created + offset), variableLinear(source), variables[source]!))
					}
				})
				const optional = listType(definition, target)!.fields[next]!.optional === true
				const given = optional ? fresh({ min: 0n, max: 1n }, path) : undefined
				if (given !== undefined) {
					targetSlots.slots.forEach((entry, index) => {
						const source = entry.given[next]!
						constraints.push(equalWhen(bits[index]!, variableLinear(given), variableLinear(source), variables[source]!))
					})
				}
				copy = { value: created, given }
				copies.set(key, copy)
			}
			current = { list: target, variable: copy.value, given: copy.given, key }
		}
		return { value: symbolOf(type, current.variable), ok: conjunction(oks), present: givenOf(current.given) }
	}

	/** 有沒有值的條件：沒有這個變數時一定有值。 */
	function givenOf(variable: number | undefined): LinearFormula {
		return variable === undefined ? TRUE : inSet(variableLinear(variable))
	}

	/**
	 * 型別的某一個值：一定沒有值的公式被引用時用。那裡的值沒有意義，但要落在 `raw` 分析給它的值域裡：算到它的輔助變數用那個值域定界，放不進去時限制
	 * 無解，什麼主張都會「證得出來」。
	 */
	function placeholder(type: ExpressionScalarType): Symbolic {
		if (type.type === 'boolean')
			return { kind: 'boolean', truth: FALSE }
		if (type.type === 'enum')
			return { kind: 'enum', cases: [{ when: TRUE, value: type.values[0]! }] }
		if (type.type === 'text')
			return { kind: 'enum', cases: [{ when: TRUE, value: literalTexts[0] ?? others[0] ?? otherText() }] }
		if (type.type === 'set')
			return { kind: 'set', members: new Map() }
		const scale = scaleOf(type)
		const [min, max] = [numericBound(type, 'min'), numericBound(type, 'max')]
		return { kind: 'number', linear: constantLinear(min !== undefined ? ceilUnits(min, scale) : max !== undefined ? floorUnits(max, scale) : 0n), scale }
	}

	/** 這一筆算不算：這一筆存在而且 `where` 成立，0 或 1。 */
	function countedOf(slot: Slot, where: LinearFormula, path: SourcePath): Linear {
		if (isTrue(where))
			return variableLinear(slot.present)
		const counted = variableLinear(fresh({ min: 0n, max: 1n }, path))
		const included = inSet(counted)
		const present = inSet(variableLinear(slot.present))
		constraints.push(anyOf(allOf(included, present, where), allOf(negate(included), anyOf(negate(present), negate(where)))))
		return counted
	}

	/** 運算元：拿來算的值，沒有值時求值失敗（D498 (1)）。型別檢查保證它不是一定沒有值的運算式。 */
	function operandOf<T = Symbolic>(node: ExpressionNode, path: SourcePath, slot: Reach<Slot> | undefined): Operand<T> {
		const { value, ok, present } = encodeNode(node, path, slot)
		return { value: value as T, ok: allOf(ok, present) }
	}

	function numberOf(node: ExpressionNode, path: SourcePath, slot: Reach<Slot> | undefined): Operand<NumberSymbol> {
		return operandOf(node, path, slot)
	}

	/**
	 * `condition` 成立時是 `then` 的值，不成立時是 `otherwise` 的值（`if` 和 `coalesce`）；`node` 是整個運算式，它的值域是輔助變數的上下界。一邊沒有值域
	 * （一定沒有值）時就是另一邊的值：走到那一邊時值沒有意義。
	 */
	function chosen(condition: LinearFormula, then: Symbolic | undefined, otherwise: Symbolic | undefined, node: ExpressionNode, path: SourcePath, slot: Reach<Slot> | undefined): Symbolic | undefined {
		if (!then || !otherwise)
			return then ?? otherwise
		if (isTrue(condition) || isFalse(condition))
			return isTrue(condition) ? then : otherwise
		if (slot?.outer && then.kind !== 'number' && then.kind !== 'boolean')
			expand(path, then.kind === 'enum' ? then.cases.length + (otherwise as EnumSymbol).cases.length : then.members.size + (otherwise as SetSymbol).members.size)
		if (then.kind === 'boolean')
			return { kind: 'boolean', truth: choose(condition, then.truth, (otherwise as TruthSymbol).truth) }
		if (then.kind === 'set') {
			// 兩支不同的值各一個新的 0/1 變數，整組照條件等於其中一支（一個析取）。
			const [x, y] = [then, otherwise as SetSymbol]
			const values = [...new Set([...x.members.keys(), ...y.members.keys()])]
			const members = new Map<string, Linear>()
			const left: LinearFormula[] = []
			const right: LinearFormula[] = []
			for (const value of values) {
				const [a, b] = [member(x, value), member(y, value)]
				if (isTrue(equalTo(a, b))) {
					members.set(value, a)
					continue
				}
				const bit = variableLinear(fresh({ min: 0n, max: 1n }, path))
				members.set(value, bit)
				left.push(equalTo(bit, a))
				right.push(equalTo(bit, b))
			}
			if (left.length > 0)
				constraints.push(anyOf(allOf(condition, conjunction(left)), allOf(negate(condition), conjunction(right))))
			return { kind: 'set', members }
		}
		if (then.kind === 'enum') {
			// 同一個值的條件合在一起，值的個數不會超過 enum 的值。
			const cases = new Map<string, LinearFormula[]>()
			for (const [guard, branch] of [[condition, then], [negate(condition), otherwise as EnumSymbol]] as const) {
				for (const { when, value } of branch.cases)
					cases.set(value, [...(cases.get(value) ?? []), allOf(guard, when)])
			}
			return { kind: 'enum', cases: [...cases].map(([value, options]) => ({ when: disjunction(options), value })) }
		}
		const [x, y, scale] = aligned(then, otherwise as NumberSymbol)
		const bounds = boundsOf(node, slot, scale)
		const result = variableLinear(fresh(bounds, path))
		// 條件就是一個 0/1 變數（例如「這個欄位有值」）而且上下界都有限時寫成線性的不等式，放鬆問題能直接用；否則拆成兩種情況。
		const bit = bitOf(condition)
		const [whenSet, whenUnset] = bit === undefined ? [] : [equalAt(bit, result, x), equalAt(addLinear(ONE, bit, -1n), result, y)]
		constraints.push(whenSet && whenUnset ? allOf(whenSet, whenUnset) : anyOf(allOf(condition, equalTo(result, x)), allOf(negate(condition), equalTo(result, y))))
		return { kind: 'number', linear: result, scale }
	}

	/**
	 * 同一筆（或都不在逐筆求值的地方）、寫法完全相同的運算式只翻一次，共用輔助變數：各翻一份時求解器不知道兩份相等，要把每一種組合都拆過。值只看運算式和那一筆，
	 * 和寫在哪裡無關；位置只用在翻不出來的說明，指第一個遇到的。
	 */
	const encodedNodes = new Map<Reach<Slot> | undefined, Map<string, Encoded>>()
	// 每一筆都翻同一批節點物件：寫法只算一次、共用同一個字串，清單很長、運算式很大時才不會用完記憶體。
	const nodeKeys = new WeakMap<ExpressionNode, string>()
	function encodeNode(node: ExpressionNode, path: SourcePath, slot: Reach<Slot> | undefined): Encoded {
		if (!('op' in node))
			return encodeOperation(node, path, slot)
		let known = encodedNodes.get(slot)
		if (!known)
			encodedNodes.set(slot, known = new Map())
		let key = nodeKeys.get(node)
		if (key === undefined)
			nodeKeys.set(node, key = JSON.stringify(node))
		let encoded = known.get(key)
		if (!encoded)
			known.set(key, encoded = encodeOperation(node, path, slot))
		return encoded
	}

	function encodeOperation(node: ExpressionNode, path: SourcePath, slot: Reach<Slot> | undefined): Encoded {
		if (slot?.outer)
			expand(path)
		if ('absent' in node)
			return { value: undefined, ok: TRUE, present: FALSE }
		if ('literal' in node) {
			const literal = node.literal
			if (literal.type === 'boolean')
				return { value: { kind: 'boolean', truth: literal.value ? TRUE : FALSE }, ok: TRUE, present: TRUE }
			if (literal.type === 'enum' || literal.type === 'text')
				return { value: { kind: 'enum', cases: [{ when: TRUE, value: literal.value }] }, ok: TRUE, present: TRUE }
			if (literal.type === 'set')
				return { value: { kind: 'set', members: new Map(literal.values.map(value => [value, ONE])) }, ok: TRUE, present: TRUE }
			const value = exact(numericLiteral(literal))
			return { value: { kind: 'number', linear: constantLinear(value.n), scale: value.scale }, ok: TRUE, present: TRUE }
		}
		if ('noun' in node) {
			const noun = scalars.get(node.noun)!
			return { value: symbolOf(noun.type, noun.variable), ok: TRUE, present: givenOf(noun.given) }
		}
		if ('formula' in node) {
			const formula = formulas.get(node.formula)!
			return { value: formula.value, ok: formula.ok, present: formula.present }
		}
		if ('field' in node) {
			const item = readFrom(node, slot)
			// 接成一份的清單屬於外面的第幾筆：外面的筆在哪一組變數是固定的，先後和輸入裡的相同。只有改寫集合時寫的（open-sets.ts）會讀。
			if (node.field === OWNER)
				return { value: { kind: 'number', linear: constantLinear(BigInt(lists.get(listType(definition, item.list)!.inside!.list)!.slots.indexOf(item.owner!))), scale: 0 }, ok: TRUE, present: TRUE }
			if (item.cells && !node.follow) {
				const { value, present, ok } = item.cells[node.field]!
				// 求不出值時整個清單公式都求不出值，讀它的運算已經看過（{@link sourceOk}）；ref 還要看得出對不對得到對方的一筆（{@link pointerOf}）。
				return { value, present, ok: listType(definition, item.list)!.fields[node.field]!.type === 'ref' ? ok : TRUE }
			}
			return node.follow ? followed(node as { field: string, follow: readonly string[] }, path, item) : { value: symbolOf(item.fields[node.field]!, item.variables[node.field]!), ok: TRUE, present: givenOf(item.given[node.field]) }
		}
		if ('position' in node)
			return { value: { kind: 'number', linear: addLinear(placeOf(readFrom({ of: node.position }, slot)), ONE), scale: 0 }, ok: TRUE, present: TRUE }
		if ('record' in node)
			return notLowered()
		switch (node.op) {
			case 'checked': {
				const evaluated = (node.evaluated ?? []).map((item, index) => encodeNode(item, [...path, 'evaluated', index], slot).ok)
				const needs = (node.needs ?? []).map((item, index) => operandOf(item, [...path, 'needs', index], slot).ok)
				const arg = encodeNode(node.arg, [...path, 'arg'], slot)
				return {
					value: arg.value,
					ok: conjunction(once([...evaluated, ...needs, arg.ok, ...(node.required ? [arg.present] : [])])),
					// `certain` 的一定有值，和值域分析一致：輔助變數的上下界是照那邊的結論訂的。
					present: node.required || node.certain ? TRUE : arg.present,
				}
			}
			case 'add':
			case 'sub': {
				const a = numberOf(node.args[0], [...path, 'args', 0], slot)
				const b = numberOf(node.args[1], [...path, 'args', 1], slot)
				const [x, y, scale] = aligned(a.value, b.value)
				return { value: { kind: 'number', linear: addLinear(x, y, node.op === 'add' ? 1n : -1n), scale }, ok: allOf(a.ok, b.ok), present: TRUE }
			}
			case 'mul': {
				const a = numberOf(node.args[0], [...path, 'args', 0], slot)
				const b = numberOf(node.args[1], [...path, 'args', 1], slot)
				const [constant, other] = a.value.linear.terms.size === 0 ? [a.value, b.value] : [b.value, a.value]
				if (constant.linear.terms.size > 0)
					throw new Unsupported('nonlinear', path, 'Multiplying two operands that both depend on inputs is outside the linear fragment')
				const product = scaleLinear(other.linear, constant.linear.constant)
				const scale = a.value.scale + b.value.scale
				const ok = allOf(a.ok, b.ok)
				if (node.scale === undefined)
					return { value: { kind: 'number', linear: product, scale }, ok, present: TRUE }
				if (node.scale >= scale)
					return { value: { kind: 'number', linear: scaleLinear(product, TEN ** BigInt(node.scale - scale)), scale: node.scale }, ok, present: TRUE }
				return { value: { kind: 'number', linear: rounded(product, TEN ** BigInt(scale - node.scale), node.rounding!, boundsOf(node, slot, node.scale), path), scale: node.scale }, ok, present: TRUE }
			}
			case 'div': {
				const a = numberOf(node.args[0], [...path, 'args', 0], slot)
				const b = numberOf(node.args[1], [...path, 'args', 1], slot)
				if (b.value.linear.terms.size > 0)
					throw new Unsupported('nonlinear', path, 'Dividing by an operand that depends on inputs is outside the linear fragment')
				const scale = node.scale!
				const divisor = b.value.linear.constant
				if (divisor === 0n)
					return { value: { kind: 'number', linear: constantLinear(0n), scale }, ok: FALSE, present: TRUE }
				// (a / 10^sa) / (b / 10^sb) 在 scale 的整數單位是 a × 10^(sb + scale) / (b × 10^sa)；除數是負的時候上下一起變號。
				const direction = divisor < 0n ? -1n : 1n
				const numerator = scaleLinear(a.value.linear, direction * TEN ** BigInt(b.value.scale + scale))
				const denominator = direction * divisor * TEN ** BigInt(a.value.scale)
				return { value: { kind: 'number', linear: rounded(numerator, denominator, node.rounding!, boundsOf(node, slot, scale), path), scale }, ok: allOf(a.ok, b.ok), present: TRUE }
			}
			case 'round': {
				const a = numberOf(node.arg, [...path, 'arg'], slot)
				const linear = node.scale >= a.value.scale
					? scaleLinear(a.value.linear, TEN ** BigInt(node.scale - a.value.scale))
					: rounded(a.value.linear, TEN ** BigInt(a.value.scale - node.scale), node.rounding, boundsOf(node, slot, node.scale), path)
				return { value: { kind: 'number', linear, scale: node.scale }, ok: a.ok, present: TRUE }
			}
			case 'min':
			case 'max': {
				const args = node.args.map((arg, index) => numberOf(arg, [...path, 'args', index], slot))
				const scale = Math.max(...args.map(arg => arg.value.scale))
				const linears = args.map(arg => scaleLinear(arg.value.linear, TEN ** BigInt(scale - arg.value.scale)))
				const ok = conjunction(args.map(arg => arg.ok))
				if (linears.length === 1)
					return { value: { kind: 'number', linear: linears[0]!, scale }, ok, present: TRUE }
				// 每一個都不隨輸入改變時直接算出來，結果還是常數，外面的乘、除才留在片段裡。
				if (linears.every(linear => linear.terms.size === 0)) {
					const constants = linears.map(linear => linear.constant)
					const pick = constants.reduce((a, b) => (node.op === 'min' ? b < a : b > a) ? b : a)
					return { value: { kind: 'number', linear: constantLinear(pick), scale }, ok, present: TRUE }
				}
				// 結果不超過（min）或不小於（max）每一個，而且等於其中一個。
				const result = variableLinear(fresh(boundsOf(node, slot, scale), path))
				constraints.push(conjunction(linears.map(linear => node.op === 'min' ? lessOrEqual(result, linear) : lessOrEqual(linear, result))))
				constraints.push(disjunction(linears.map(linear => equalTo(result, linear))))
				return { value: { kind: 'number', linear: result, scale }, ok, present: TRUE }
			}
			case 'if': {
				const condition = encodePredicate(node.condition, [...path, 'condition'], slot)
				const then = encodeNode(node.then, [...path, 'then'], slot)
				const otherwise = encodeNode(node.else, [...path, 'else'], slot)
				return {
					value: chosen(condition.truth, then.value, otherwise.value, node, path, slot),
					ok: allOf(condition.ok, choose(condition.truth, then.ok, otherwise.ok)),
					present: choose(condition.truth, then.present, otherwise.present),
				}
			}
			case 'coalesce': {
				// 從最後一個往前合：前面有值就是它，否則是後面的結果；前面有值時後面的不求值。每一步的值域是從這一個開始的那一段：整個 `coalesce` 的值域不包括
				// 一定有值的運算元後面的那些，放不下它們的值。
				const args = node.args.map((arg, index) => encodeNode(arg, [...path, 'args', index], slot))
				return args.reduceRight((rest, arg, index) => ({
					value: chosen(arg.present, arg.value, rest.value, { op: 'coalesce', args: node.args.slice(index) }, path, slot),
					ok: allOf(arg.ok, anyOf(arg.present, rest.ok)),
					present: anyOf(arg.present, rest.present),
				}))
			}
			case 'sum': {
				let sum: NumberSymbol = { kind: 'number', linear: constantLinear(0n), scale: 0 }
				// 每一筆的小數位數可以不同：條件對這一筆是常數時（第幾筆、哪一份 `collect`），`of` 只剩其中一支。
				const add = (value: Linear, valueScale: number): void => {
					const [x, y, scale] = aligned(sum, { kind: 'number', linear: value, scale: valueScale })
					sum = { kind: 'number', linear: addLinear(x, y), scale }
				}
				const oks: LinearFormula[] = []
				for (const item of slotsOf(node, path, slot)) {
					const inner = inside(item, node, slot)
					const present = inSet(variableLinear(item.present))
					const where = node.where ? encodePredicate(node.where, [...path, 'where'], inner) : { truth: TRUE, ok: TRUE }
					const of = numberOf(node.of, [...path, 'of'], inner)
					const { scale } = of.value
					// 沒有這一筆時不求值；有的時候先求 where，成立才求 of。
					oks.push(anyOf(negate(present), allOf(where.ok, anyOf(negate(where.truth), of.ok))))
					// counted 是 0 或 1：這一筆存在而且 where 成立。
					const counted = countedOf(item, where.truth, path)
					const value = of.value.linear
					if (value.terms.size === 0) {
						add(scaleLinear(counted, value.constant), scale)
						continue
					}
					// 這一筆貢獻的值 term：counted 是 1 時等於 value，是 0 時等於 0。value 的上下界都有限時寫成線性的不等式，
					// 放鬆問題就能直接用；否則拆成兩種情況。
					const { min, max } = boundsOf(node.of, inner, scale)
					const zero = constantLinear(0n)
					const term = variableLinear(fresh({
						...(min === undefined ? {} : { min: min < 0n ? min : 0n }),
						...(max === undefined ? {} : { max: max > 0n ? max : 0n }),
					}, path))
					if (min === undefined || max === undefined) {
						const included = lessOrEqual(constantLinear(1n), counted)
						constraints.push(anyOf(allOf(included, equalTo(term, value)), allOf(negate(included), equalTo(term, zero))))
					}
					else {
						constraints.push(allOf(
							lessOrEqual(scaleLinear(counted, min), term),
							lessOrEqual(term, scaleLinear(counted, max)),
							// value − max × (1 − counted) ≤ term ≤ value − min × (1 − counted)
							lessOrEqual(addLinear(addLinear(value, constantLinear(-max)), counted, max), term),
							lessOrEqual(term, addLinear(addLinear(value, constantLinear(-min)), counted, min)),
						))
					}
					add(term, scale)
				}
				return { value: sum, ok: allOf(sourceOk(node), conjunction(oks)), present: TRUE }
			}
			case 'foldCase': {
				const a = operandOf<EnumSymbol>(node.arg, [...path, 'arg'], slot)
				return { value: { kind: 'enum', ...texts!.foldCase(a.value, node.letters, path) }, ok: a.ok, present: TRUE }
			}
			case 'union':
			case 'intersect':
			case 'difference': {
				const a = operandOf<SetSymbol>(node.args[0], [...path, 'args', 0], slot)
				const b = operandOf<SetSymbol>(node.args[1], [...path, 'args', 1], slot)
				return { value: combined(node.op, a.value, b.value, path), ok: allOf(a.ok, b.ok), present: TRUE }
			}
			case 'count': {
				if ('arg' in node) {
					const a = operandOf<SetSymbol>(node.arg, [...path, 'arg'], slot)
					const total = [...a.value.members.values()].reduce((sum, bit) => addLinear(sum, bit), ZERO)
					return { value: { kind: 'number', linear: total, scale: 0 }, ok: a.ok, present: TRUE }
				}
				// list 的筆數（D467 (3)）：每一筆算不算的 0/1 加起來；每一筆都求 `where`。
				let total = ZERO
				const oks: LinearFormula[] = []
				for (const item of slotsOf(node, path, slot)) {
					const where = node.where ? encodePredicate(node.where, [...path, 'where'], inside(item, node, slot)) : { truth: TRUE, ok: TRUE }
					oks.push(anyOf(negate(inSet(variableLinear(item.present))), where.ok))
					total = addLinear(total, countedOf(item, where.truth, path))
				}
				return { value: { kind: 'number', linear: total, scale: 0 }, ok: allOf(sourceOk(node), conjunction(oks)), present: TRUE }
			}
			case 'unionOver':
			case 'intersectOver': {
				// 每一筆的集合逐值合起來（D466）：聯集是「存在而且在裡面」的或，交集是「不存在或在裡面」的且。
				const items = slotsOf(node, path, slot)
					.map(item => ({ present: variableLinear(item.present), of: operandOf<SetSymbol>(node.of, [...path, 'of'], inside(item, node, slot)) }))
				const values = node.op === 'unionOver'
					? [...new Set(items.flatMap(item => [...item.of.value.members.keys()]))]
					: compiled.universes.get(JSON.stringify(path))!
				const members = new Map(values.map(value => [value, items.reduce((bit, item) => node.op === 'unionOver'
					? combineBits('union', bit, combineBits('intersect', item.present, member(item.of.value, value), path), path)
					: combineBits('intersect', bit, combineBits('union', addLinear(ONE, item.present, -1n), member(item.of.value, value), path), path), node.op === 'unionOver' ? ZERO : ONE)]))
				return { value: { kind: 'set', members }, ok: allOf(sourceOk(node), conjunction(items.map(item => anyOf(negate(inSet(item.present)), item.of.ok)))), present: TRUE }
			}
			case 'collect':
				return taken(node, path, slot)
			case 'concat':
				// 只是清單公式的整個運算式，由 lists.ts 的 `listFormulaOf` 拆成一份一份。
				return notLowered()
		}
	}

	const total = (bits: readonly Linear[]): Linear => bits.reduce((sum, bit) => addLinear(sum, bit), ZERO)
	const bitAt = (path: SourcePath): Linear => variableLinear(fresh({ min: 0n, max: 1n }, path))
	/** 這幾個 0/1 都是 1 時 `then` 成立。 */
	const whenAll = (bits: readonly Linear[], then: LinearFormula): LinearFormula => anyOf(...bits.map(bit => negate(inSet(bit))), then)
	/** 這幾個值都在裡面的範圍；有一個沒有界時沒有界。 */
	function spanOf(linears: readonly Linear[]): IntegerVariable {
		const bounds = linears.map(linear => extent(linear, variable => variables[variable]!))
		const [min, max] = [bounds.map(item => item.min), bounds.map(item => item.max)]
		return {
			...(min.includes(undefined) ? {} : { min: (min as bigint[]).reduce((a, b) => a < b ? a : b) }),
			...(max.includes(undefined) ? {} : { max: (max as bigint[]).reduce((a, b) => a > b ? a : b) }),
		}
	}

	/** 同一筆裡只有 `of` 不同的 `collect` 選的是同一筆，只翻一次：選到的 `record` 每個欄位各是一個（lowering.ts），各選各的時求解器不知道它們相同。 */
	const selections = new Map<Reach<Slot> | undefined, Map<string, Selected>>()
	function selected(node: ExpressionCollect, path: SourcePath, slot: Reach<Slot> | undefined): Selected {
		const known = selections.get(slot) ?? new Map<string, Selected>()
		selections.set(slot, known)
		const key = JSON.stringify({ ...node, of: undefined })
		const found = known.get(key) ?? select(node, path, slot)
		known.set(key, found)
		return found
	}
	/** `collect` 讀的每一筆、`where` 成立的（0/1）和每一層排序的值；`ok` 是來源和這些都求得出值。 */
	function arranged(node: ExpressionCollect, path: SourcePath, slot: Reach<Slot> | undefined): { readonly items: readonly Reach<Slot>[], readonly kept: readonly Linear[], readonly layers: Layer[], readonly ok: LinearFormula } {
		const items = slotsOf(node, path, slot)
			.map(item => inside(item, node, slot))
		const oks: LinearFormula[] = [sourceOk(node)]
		const kept = items.map((inner) => {
			const where = node.where ? encodePredicate(node.where, [...path, 'where'], inner) : { truth: TRUE, ok: TRUE }
			oks.push(whenAll([variableLinear(inner.item.present)], where.ok))
			return countedOf(inner.item, where.truth, path)
		})
		const name = listName(node.list)
		const type = listType(definition, name)!
		const layers = (node.orderBy ?? []).map(({ by, direction }, index): Layer => {
			const keys = items.map((inner, at) => {
				const key = operandOf<NumberSymbol | EnumSymbol>(by, [...path, 'orderBy', index, 'by'], inner)
				oks.push(whenAll([kept[at]!], key.ok))
				if (slot && key.value.kind === 'enum')
					expand(path, widthOf(key.value))
				// 文字比的是名次（D497）。
				return key.value.kind === 'enum' ? { linear: texts!.rank(key.value, path), scale: 0 } : key.value
			})
			const scale = Math.max(0, ...keys.map(key => key.scale))
			const sign = direction === 'desc' ? -1n : 1n
			// 識別值不重複是名詞的限制；清單公式的識別值重複時是求不出值，不能當成不會發生，不然限制會無解。文字的名次在標記很多時不一定不同（linear-text.ts）。
			const unique = lists.has(name) && !type.inside && isIdentity(type, node, by) && (type.fields[type.identity!]!.type === 'integer')
			return { scale, keys: keys.map(key => scaleLinear(key.linear, sign * TEN ** BigInt(scale - key.scale))), ...(unique ? { unique } : {}) }
		})
		return { items, kept, layers, ok: conjunction(oks) }
	}
	/**
	 * 一層一層留下排在最前面的：每一層一個變數是留下來的裡面最前面的值，等於它的留下，比它後面的不留。限制的數量是筆數乘以層數；兩筆兩筆比的話是筆數的平方，沒有範圍的欄位還會拆出很多種情況。
	 */
	function select(node: ExpressionCollect, path: SourcePath, slot: Reach<Slot> | undefined): Selected {
		const { items, kept, layers, ok } = arranged(node, path, slot)
		// 清單公式的位置不是固定的：接在最後當成一層，選出來的就是唯一的一筆。
		if (items.some(({ item }) => item.place) && placedLast(listType(definition, listName(node.list))!, node))
			layers.push({ scale: 0, keys: items.map(({ item }) => placeOf(item)) })
		// 最多一筆時不用比。
		if (items.length <= 1)
			return { any: kept[0] ?? ZERO, items, first: kept, best: layers.map(({ keys: [key], scale }) => ({ linear: key ?? ZERO, scale })), ok }
		const any = bitAt(path)
		constraints.push(...kept.map(bit => lessOrEqual(bit, any)), lessOrEqual(any, total(kept)))
		let first: readonly Linear[] = kept
		const best = layers.map(({ keys, scale }) => {
			const least = variableLinear(fresh(spanOf(keys), path))
			const before = first
			first = keys.map((key, index) => {
				const bit = bitAt(path)
				const stays = before[index]!
				constraints.push(
					lessOrEqual(bit, stays),
					whenAll([bit], lessOrEqual(key, least)),
					whenAll([stays], lessOrEqual(least, key)),
					anyOf(negate(inSet(stays)), inSet(bit), lessThan(least, key)),
				)
				return bit
			})
			constraints.push(lessOrEqual(any, total(first)))
			return { linear: least, scale }
		})
		return { any, items, first, best, ok }
	}

	/** `collect` 的結果：並列第一的每一筆 `of` 都要一樣（或都沒有值），否則求不出值；照位置選的取最前面的那一筆。 */
	function taken(node: ExpressionCollect, path: SourcePath, slot: Reach<Slot> | undefined): Encoded {
		const { any, items, first, best, ok } = selected(node, path, slot)
		const type = listType(definition, listName(node.list))!
		const results = items.map(inner => encodeNode(node.of!, [...path, 'of'], inner))
		const [one] = results
		const some = inSet(any)
		if (!one)
			return { value: anyIn(raw.node(node, slot && listsOf(slot))), ok, present: FALSE }
		const inPlace = placedLast(type, node)
		let chosen = first
		if (inPlace && items.length > 1) {
			// 取前面沒有別的並列第一的那一筆。
			expand(path, items.length * items.length)
			chosen = items.map(() => bitAt(path))
			constraints.push(...chosen.map((bit, index) => lessOrEqual(bit, first[index]!)), equalTo(total(chosen), any), ...first.map((bit, index) => lessOrEqual(bit, total(chosen.slice(0, index + 1)))))
		}
		const evaluated = conjunction(results.map((result, index) => whenAll([chosen[index]!], result.ok)))
		// 每一筆算出來都一樣，或只有一筆：結果就是它的。
		if (items.length === 1 || sameForAll(node.of!))
			return { value: one.value, ok: allOf(ok, evaluated), present: allOf(some, one.present) }
		const certain = results.every(result => isTrue(result.present))
		const ties = !neverTies(type, node)
		const key = orderKeyOf(node)
		if (key !== undefined && one.value?.kind === 'number')
			return { value: { kind: 'number', linear: node.orderBy![key]!.direction === 'desc' ? scaleLinear(best[key]!.linear, -1n) : best[key]!.linear, scale: best[key]!.scale }, ok, present: some }
		// 可能並列時選其中一筆當結果，再要求其他的都和它一樣：輔助變數對每一組輸入都有解。清單公式的識別值重複時，照識別欄位排也會選到好幾筆：來源求不出值已經算進 `ok`，這裡只要讓限制有解。
		if (ties || (!inPlace && mayRepeatIdentity(definition, listName(node.list))) || (key !== undefined && !inPlace)) {
			chosen = items.map(() => bitAt(path))
			constraints.push(...chosen.map((bit, index) => lessOrEqual(bit, first[index]!)), equalTo(total(chosen), any))
		}
		const given = certain ? undefined : bitAt(path)
		if (given)
			constraints.push(...results.map((result, index) => whenAll([chosen[index]!], anyOf(allOf(inSet(given), result.present), allOf(negate(inSet(given)), negate(result.present))))))
		const { value, defines, equals } = resultOf(results.map(result => result.value), node, path, items[0]!, slot)
		constraints.push(...items.map((_, index) => whenAll([chosen[index]!], defines(index))))
		const agree = ties
			? conjunction(results.map((result, index) => whenAll([first[index]!], allOf(
					given ? anyOf(allOf(inSet(given), result.present), allOf(negate(inSet(given)), negate(result.present))) : TRUE,
					anyOf(negate(result.present), equals(index)),
				))))
			: TRUE
		return { value, ok: allOf(ok, evaluated, agree), present: given ? allOf(some, inSet(given)) : some }
	}

	/**
	 * 一個新的值，等於 `values` 裡選到的那一個：`defines` 是等於第幾個的條件（放進限制），`equals` 是和第幾個相同的條件（放進求不求得出值）。沒有選到任何一個時是哪個值都可以，不會讓限制無解。
	 */
	function resultOf(values: readonly (Symbolic | undefined)[], node: ExpressionCollect, path: SourcePath, inner: Reach<Slot>, slot: Reach<Slot> | undefined): { readonly value: Symbolic | undefined, readonly defines: (index: number) => LinearFormula, readonly equals: (index: number) => LinearFormula } {
		const [one] = values
		if (!one)
			return { value: undefined, defines: () => TRUE, equals: () => TRUE }
		if (one.kind === 'number') {
			const numbers = values as readonly NumberSymbol[]
			const scale = Math.max(...numbers.map(item => item.scale))
			const linears = numbers.map(item => scaleLinear(item.linear, TEN ** BigInt(scale - item.scale)))
			const result = variableLinear(fresh(boundsOf(node.of!, inner, scale), path))
			const equals = (index: number): LinearFormula => equalTo(linears[index]!, result)
			return { value: { kind: 'number', linear: result, scale }, defines: equals, equals }
		}
		if (one.kind === 'boolean') {
			const result = bitAt(path)
			const value: TruthSymbol = { kind: 'boolean', truth: inSet(result) }
			const equals = (index: number): LinearFormula => same(values[index]!, value)
			return { value, defines: equals, equals }
		}
		if (one.kind === 'set') {
			const sets = values as readonly SetSymbol[]
			const members = new Map([...new Set(sets.flatMap(item => [...item.members.keys()]))].map(value => [value, bitAt(path)] as const))
			if (slot)
				expand(path, sets.length * members.size)
			const equals = (index: number): LinearFormula => conjunction([...members].map(([value, bit]) => equalTo(member(sets[index]!, value), bit)))
			return { value: { kind: 'set', members }, defines: equals, equals }
		}
		// 每一筆都是同一份可能的值上的變數時，相等是一條等式；否則逐值寫。
		const enums = values as readonly EnumSymbol[]
		const shared = one.variable && enums.every(item => item.variable && JSON.stringify(item.variable.values) === JSON.stringify(one.variable!.values)) ? one.variable.values : undefined
		const all = shared ?? [...new Set(enums.flatMap(item => item.cases.map(({ value }) => value)))]
		const result = fresh({ min: 0n, max: BigInt(all.length - 1) }, path)
		const linear = variableLinear(result)
		if (slot && !shared)
			expand(path, enums.reduce((sum, item) => sum + item.cases.length, 0))
		const position = new Map(all.map((value, index) => [value, constantLinear(BigInt(index))]))
		const equals = (index: number): LinearFormula => shared
			? equalTo(variableLinear(enums[index]!.variable!.index), linear)
			: conjunction(enums[index]!.cases.map(({ when, value }) => anyOf(negate(when), equalTo(linear, position.get(value)!))))
		return { value: { kind: 'enum', cases: all.map(value => ({ when: equalTo(linear, position.get(value)!), value })), variable: { index: result, values: all } }, defines: equals, equals }
	}

	/** 值域裡的某一個值，給一定沒有值的 `collect`（清單一筆都放不下）用：值沒有意義，但要落在值域裡（{@link placeholder}）。 */
	function anyIn(range: ValueRange): Symbolic | undefined {
		switch (range.kind) {
			case 'number': {
				const value = range.lower ?? range.upper ?? { n: 0n, scale: 0 }
				return { kind: 'number', linear: constantLinear(value.n), scale: value.scale }
			}
			case 'boolean':
				return { kind: 'boolean', truth: range.mayBeTrue ? TRUE : FALSE }
			case 'enum':
				return { kind: 'enum', cases: [{ when: TRUE, value: range.values[0]! }] }
			case 'text':
				return { kind: 'enum', cases: [{ when: TRUE, value: range.values?.[0] ?? literalTexts[0] ?? others[0] ?? otherText() }] }
			case 'set':
				return { kind: 'set', members: new Map() }
			case 'none':
				return undefined
		}
	}

	function encodePredicate(predicate: ExpressionPredicate, path: SourcePath, slot: Reach<Slot> | undefined): EncodedPredicate {
		if (slot?.outer)
			expand(path)
		if ('predicate' in predicate)
			return predicates.get(predicate.predicate)!
		switch (predicate.op) {
			case 'all':
			case 'any': {
				const args = predicate.args.map((arg, index) => encodePredicate(arg, [...path, 'args', index], slot))
				// 短路：`all` 前面的不成立、`any` 前面的成立時，後面的不求值。
				const ok = args.reduceRight((rest, arg) => allOf(arg.ok, anyOf(predicate.op === 'all' ? negate(arg.truth) : arg.truth, rest)), TRUE)
				const truths = args.map(arg => arg.truth)
				return { truth: predicate.op === 'all' ? conjunction(truths) : disjunction(truths), ok }
			}
			case 'not': {
				const arg = encodePredicate(predicate.args[0], [...path, 'args', 0], slot)
				return { truth: negate(arg.truth), ok: arg.ok }
			}
			case 'in': {
				const left = operandOf(predicate.args[0], [...path, 'args', 0], slot)
				const options = predicate.args[1].map((option, index) => operandOf(option, [...path, 'args', 1, index], slot))
				const matches = options.map(option => matching(left.value, option.value, path, slot))
				// 選項照順序比，比到相等就停。
				const ok = options.reduceRight((rest, option, index) => allOf(option.ok, anyOf(matches[index]!, rest)), TRUE)
				return { truth: disjunction(matches), ok: allOf(left.ok, ok) }
			}
			case 'contains': {
				const set = operandOf<SetSymbol>(predicate.args[0], [...path, 'args', 0], slot)
				const element = operandOf<EnumSymbol>(predicate.args[1], [...path, 'args', 1], slot)
				const ok = allOf(set.ok, element.ok)
				if (slot?.outer)
					expand(path, element.value.cases.length)
				const bits = element.value.cases.length > 1 ? oneHot(element.value.cases, path) : undefined
				if (bits) {
					// 值是 v 而且 v 在集合裡：兩個 0/1 加起來是 2。否定是每個值各一條「加起來不超過 1」，沒有析取。
					return { truth: disjunction([...bits].map(([value, bit]) => {
						const inside = member(set.value, value)
						const known = constantBit(inside)
						return known === undefined ? lessOrEqual(constantLinear(2n), addLinear(bit, inside)) : known === 1n ? inSet(bit) : FALSE
					})), ok }
				}
				return { truth: disjunction(element.value.cases.map(({ when, value }) => allOf(when, inSet(member(set.value, value))))), ok }
			}
			case 'isPresent': {
				const a = encodeNode(predicate.args[0], [...path, 'args', 0], slot)
				return { truth: a.present, ok: a.ok }
			}
			case 'matches': {
				const a = operandOf<EnumSymbol>(predicate.args[0], [...path, 'args', 0], slot)
				if (slot?.outer)
					expand(path, widthOf(a.value))
				return { truth: texts!.matches(a.value, predicate.pattern, path), ok: a.ok }
			}
			case 'subset': {
				const a = operandOf<SetSymbol>(predicate.args[0], [...path, 'args', 0], slot)
				const b = operandOf<SetSymbol>(predicate.args[1], [...path, 'args', 1], slot)
				if (slot?.outer)
					expand(path, widthOf(a.value))
				return { truth: conjunction([...a.value.members].map(([value, bit]) => lessOrEqual(bit, member(b.value, value)))), ok: allOf(a.ok, b.ok) }
			}
			case 'isEmpty': {
				const a = operandOf<SetSymbol>(predicate.args[0], [...path, 'args', 0], slot)
				if (slot?.outer)
					expand(path, widthOf(a.value))
				// 逐值寫：否定是「某個值在裡面」的析取，每一種情況的放鬆問題通常馬上就看得出矛盾。
				return { truth: conjunction([...a.value.members.values()].map(bit => lessOrEqual(bit, ZERO))), ok: a.ok }
			}
			case 'forall':
			case 'exists': {
				// 每一筆：不存在，或 `holds` 成立（`forall`）；存在而且成立（`exists`）。每一筆都求值，不短路。
				const items = slotsOf(predicate, path, slot)
					.map(item => ({ present: allOf(inSet(variableLinear(item.present)), pairedAt(predicate, item, slot)), holds: encodePredicate(predicate.holds, [...path, 'holds'], inside(item, predicate, slot)) }))
				return {
					truth: predicate.op === 'forall'
						? conjunction(items.map(item => anyOf(negate(item.present), item.holds.truth)))
						: disjunction(items.map(item => allOf(item.present, item.holds.truth))),
					ok: allOf(sourceOk(predicate), conjunction(items.map(item => anyOf(negate(item.present), item.holds.ok)))),
				}
			}
			default: {
				const a = operandOf(predicate.args[0], [...path, 'args', 0], slot)
				const b = operandOf(predicate.args[1], [...path, 'args', 1], slot)
				const ok = allOf(a.ok, b.ok)
				if (slot?.outer && (predicate.op === 'eq' || predicate.op === 'neq')) {
					const equal = shared(matching(a.value, b.value, path, slot), path)
					return { truth: predicate.op === 'eq' ? equal : negate(equal), ok }
				}
				const direct = sameVariable(a.value, b.value)
				if (predicate.op === 'eq')
					return { truth: direct ?? same(a.value, b.value), ok }
				if (predicate.op === 'neq')
					return { truth: direct ? negate(direct) : different(a.value, b.value), ok }
				if (slot?.outer)
					expand(path, widthOf(a.value) + widthOf(b.value))
				// text 比的是名次（D497）。
				const [x, y] = a.value.kind === 'enum' ? [texts!.rank(a.value, path), texts!.rank(b.value as EnumSymbol, path)] : aligned(a.value as NumberSymbol, b.value as NumberSymbol)
				switch (predicate.op) {
					case 'lt':
						return { truth: lessThan(x, y), ok }
					case 'lte':
						return { truth: lessOrEqual(x, y), ok }
					case 'gt':
						return { truth: lessThan(y, x), ok }
					case 'gte':
						return { truth: lessOrEqual(y, x), ok }
				}
			}
		}
	}

	/** 一份清單在輸入裡最多幾筆；接成一份的是外面的每一筆各一份。 */
	function slotCount(name: string): number | undefined {
		const type = listType(definition, name)!
		const own = listSize(itemLimit(type), size)
		const around = type.inside ? slotCount(type.inside.list) : 1
		return own === undefined || around === undefined ? undefined : own * around
	}
	// 每個 text 變數各一個「其他的值」：先數出要幾個（純量的名詞一個，list 的 text 欄位每一筆一個），變數才建得出值域。
	for (const name of needed) {
		const type = definition.nouns[name]!.type
		const count = type.type === 'text'
			? 1
			: type.type === 'list'
				? Object.values(scalarFields(definition, type))
					.filter(field => field.type === 'text').length * (slotCount(name) ?? 0)
				: 0
		for (let index = 0; index < count; index++)
			others.push(otherText())
	}
	if (textUse && others.length > MAX_TEXT_MARKERS && textUse.patterns.length + textUse.letters.length + Number(textUse.ordered) > 0)
		throw new Unsupported('budget', [], `The proof relates the patterns, letter case or order of at most ${MAX_TEXT_MARKERS} texts; the nouns it reads have ${others.length}`)
	// 沒有任何字面值，也沒有讀到 text 名詞時，文字只會來自一定沒有值的公式：給一個字面值當佔位的值，`foldCase` 的結果才有值可以放。
	if (textUse && literalTexts.length + others.length === 0)
		literalTexts.push('')
	if (textUse) {
		texts = textModel({ use: textUse, literals: literalTexts, markers: others, newMarker: otherText, fresh, constraints, matches: (pattern, value) => {
			const result = matcher(pattern, value)
			if (result === undefined)
				throw new Unsupported('budget', [], `Matching the texts of the definition against its patterns took more than ${MAX_LITERAL_STEPS} steps`)
			return result
		} })
	}
	/**
	 * 有沒有值的 0/1 變數；一定有值時沒有。受外層的 `record` 限制的（{@link ExpressionWithin}）：必填的和外層的標記同一個變數，可以不給的不超過外層的。標記的名稱排在裡面的欄位前面
	 * （`#` 小於 `.`），所以照名稱建變數時外層的已經有了。
	 */
	function givenVariable(type: ExpressionScalarType, outer: (name: string) => number, path: SourcePath): number | undefined {
		if (!type.optional)
			return undefined
		if (type.within !== undefined && type.tied)
			return outer(type.within)
		const given = fresh({ min: 0n, max: 1n }, path)
		if (type.within !== undefined)
			constraints.push(lessOrEqual(variableLinear(given), variableLinear(outer(type.within))))
		return given
	}
	/**
	 * 有 `onlyIf` 的有沒有值，就是看的欄位是不是那幾個值之一（沒有值時不是，D509）。全部寫成線性的式子，不拆情況：兩個值的 enum 直接用它的變數，更多的用每個值一個的 0/1 變數。
	 */
	function governed(given: number, condition: NonNullable<ReturnType<typeof onlyIfOf>>, governor: { readonly type: ExpressionScalarType, readonly variable: number, readonly given?: number | undefined }, path: SourcePath): void {
		const { values } = governor.type as Extract<ExpressionScalarType, { type: 'enum' }>
		const chosen = values.map(value => condition.values.includes(value))
		const variable = variableLinear(governor.variable)
		const bits = (): readonly Linear[] => {
			const found = oneHot((symbolOf(governor.type, governor.variable) as EnumSymbol).cases, path)!
			return values.flatMap((value, index) => chosen[index] ? [found.get(value)!] : [])
		}
		const holds = chosen.every(Boolean)
			? ONE
			: values.length === 2
				? chosen[1] ? variable : addLinear(ONE, variable, -1n)
				: bits()
						.reduce((sum, bit) => addLinear(sum, bit), ZERO)
		if (governor.given === undefined)
			return void constraints.push(equalTo(variableLinear(given), holds))
		const other = variableLinear(governor.given)
		constraints.push(lessOrEqual(variableLinear(given), holds), lessOrEqual(variableLinear(given), other), lessOrEqual(addLinear(addLinear(holds, other), ONE, -1n), variableLinear(given)))
	}
	for (const name of [...needed].sort()) {
		const type = definition.nouns[name]!.type
		if (type.type !== 'list') {
			const variable = scalarVariable(type as ExpressionScalarType, ['nouns', name], true)
			const given = givenVariable(type as ExpressionScalarType, within => scalars.get(within)!.given!, ['nouns', name])
			scalars.set(name, { type: type as ExpressionScalarType, variable, ...(given === undefined ? {} : { given }) })
			continue
		}
		const count = listSize(itemLimit(type), size)
		if (count === undefined)
			throw new Unsupported('unbounded-list', ['nouns', name], `The list ${name} has no maxItems, so sums over it cannot be expanded`)
		const { [OWNER]: _, ...fields } = scalarFields(definition, type)
		const slots: Slot[] = []
		// 接成一份的清單：外面的每一筆各有一份，名稱比外面的長，所以外面的已經建好了。
		const owners: readonly (Slot | undefined)[] = type.inside ? lists.get(type.inside.list)!.slots : [undefined]
		for (const [index, owner] of owners.flatMap(each => Array.from({ length: count }, (_, at) => [at, each] as const))) {
			const present = fresh({ min: 0n, max: 1n }, ['nouns', name])
			// 存在的筆排在前面：前一筆不存在時，這一筆也不存在。
			if (index > 0)
				constraints.push(lessOrEqual(variableLinear(present), variableLinear(slots.at(-1)!.present)))
			else if (owner)
				// 外面那一筆存在、而且有給這份清單時才有。
				[owner.present, owner.given[type.inside!.mark]].forEach(bit => bit !== undefined && constraints.push(lessOrEqual(variableLinear(present), variableLinear(bit))))
			const entries: Record<string, number> = Object.create(null)
			const given: Record<string, number> = Object.create(null)
			for (const field of Object.keys(fields)
				.sort()) {
				entries[field] = scalarVariable(fields[field]!, ['nouns', name])
				const variable = givenVariable(type.fields[field]! as ExpressionScalarType, within => given[within]!, ['nouns', name])
				if (variable !== undefined)
					given[field] = variable
			}
			for (const field in fields) {
				const condition = onlyIfOf(type.fields[field]!)
				if (condition)
					governed(given[field]!, condition, { type: fields[condition.key]!, variable: entries[condition.key]!, given: given[condition.key] }, ['nouns', name])
			}
			slots.push({ list: name, ...(owner ? { owner } : {}), position: index, fields, present, variables: entries, given })
		}
		lists.set(name, { fields, slots })
	}
	for (const [name, { type, given }] of scalars) {
		const condition = onlyIfOf(type)
		if (condition)
			governed(given!, condition, scalars.get(condition.key)!, ['nouns', name])
	}
	// 參照完整性（D467 (2)）：識別值不重複，ref 指到對方存在的一筆（對方也在這次的輸入裡時，和求值相同，D487 (1)）。
	for (const [name, { slots }] of [...lists].sort(([a], [b]) => a < b ? -1 : 1)) {
		const type = listType(definition, name)!
		const identity = identityOf(type)
		if (identity !== undefined && !sortable(name))
			slots.forEach((slot, index) => constraints.push(...distinct(slots.slice(index - slot.position, index), slot, identity)))
		else if (identity !== undefined)
			slots.forEach((slot, index) => index > 0 && slots[index - 1]!.owner === slot.owner && constraints.push(increasing(slots[index - 1]!, slot, identity)))
		for (const field of Object.keys(type.fields)
			.sort()) {
			const ref = type.fields[field]!
			if (ref.type !== 'ref' || !lists.has(ref.list))
				continue
			for (const slot of slots) {
				// 沒有值的 ref 不指到任何一筆（D498 (1)）。
				const given = slot.given[field]
				const exists = given === undefined ? variableLinear(slot.present) : combineBits('intersect', variableLinear(slot.present), variableLinear(given), ['nouns', name])
				matchesOf(`${name}#${slot.variables[field]}`, variableLinear(slot.variables[field]!), variables[slot.variables[field]!]!, ref.list, exists, ['nouns', name])
			}
		}
	}
	/**
	 * 識別值不重複：存在的筆照識別值嚴格遞增排。結果和筆的順序無關時（`sum`、`count`、量詞、`unionOver`、`intersectOver` 都是，看順序的見 {@link distinct}）只看
	 * 排好的順序不會漏掉反例。範圍有限時只限制存在的筆（big-M）；只有一端有界時往沒有界的方向排，不存在的筆也照排，一定排得下。
	 */
	function increasing(previous: Slot, slot: Slot, identity: string): LinearFormula {
		const [a, b] = [variableLinear(previous.variables[identity]!), variableLinear(slot.variables[identity]!)]
		const bounds = variables[previous.variables[identity]!]!
		if (bounds.min !== undefined && bounds.max !== undefined) {
			const span = bounds.max - bounds.min + 1n
			// b − a − span × present ≥ 1 − span：存在時 b ≥ a + 1，不存在時永遠成立。
			return lessOrEqual(constantLinear(1n - span), addLinear(addLinear(b, a, -1n), variableLinear(slot.present), -span))
		}
		return bounds.max === undefined ? lessThan(a, b) : lessThan(b, a)
	}

	/** 識別值不重複，順序照輸入的：這一筆存在時，和同一份裡前面的每一筆都不同（前面的一定也存在）。每兩筆一條，算進展開的大小。 */
	function distinct(previous: readonly Slot[], slot: Slot, identity: string): readonly LinearFormula[] {
		expand(['nouns', slot.list], previous.length * 3)
		const value = variableLinear(slot.variables[identity]!)
		return previous.map((other) => {
			const before = variableLinear(other.variables[identity]!)
			return splitLast(anyOf(negate(inSet(variableLinear(slot.present))), lessThan(before, value), lessThan(value, before)))
		})
	}

	const names = new Map<LinearFormula, LinearFormula>()
	/**
	 * 讓一個公式的條件可以被引用很多次：同時要成立的攤平後各留一份（不會比定義裡的限制多），裡面太大的「或」換成一個 0/1 的變數，限制它和那個「或」同時成立或不成立。平的不換：
	 * 換了求解要多分一次情況。
	 */
	function named(condition: LinearFormula, path: SourcePath): LinearFormula {
		return conjunction(once([condition])
			.map((part) => {
				if (sizeOf(part) <= MAX_REPEATED_SIZE)
					return part
				let bit = names.get(part)
				if (!bit) {
					bit = inSet(variableLinear(fresh({ min: 0n, max: 1n }, path)))
					constraints.push(anyOf(allOf(bit, part), allOf(negate(bit), negate(part))))
					names.set(part, bit)
				}
				return bit
			}))
	}

	// 照「被引用的先」的順序翻，引用的地方直接查表。
	for (const key of compiled.order) {
		if (!keys.has(key))
			continue
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		if (kind === 'predicate') {
			predicates.set(name, encodePredicate(definition.predicates![name]!.predicate, ['predicates', name, 'predicate'], undefined))
			continue
		}
		const list = listFormulaOf(definition, name)
		if (list) {
			encodeList(name, list)
			continue
		}
		const formula = definition.formulas![name]!
		formulas.set(name, settled(formula.type as ExpressionScalarType, encodeNode(formula.expression, ['formulas', name, 'expression'], undefined), raw.formulas.get(name)!, name, compiled.expanded, other => formulas.get(other)!))
	}

	/** 一個運算式放進宣告的型別（公式，或清單公式的一個欄位）；`sibling` 是 `onlyIf` 看的那一個，`range` 是它在值域分析裡的結果。 */
	function settled(type: ExpressionScalarType, encoded: Encoded, range: Pick<CellRange, 'within' | 'allowed'>, name: string, expanded: boolean, sibling: (name: string) => EncodedFormula): EncodedFormula {
		// 不是 `optional` 的公式沒有值時求不出值（D498 (1)）；是的話沒有值不算超出範圍。
		const present = type.optional ? encoded.present : TRUE
		const body = { value: encoded.value ?? placeholder(type), ok: type.optional ? encoded.ok : allOf(encoded.ok, encoded.present) }
		let inRange = TRUE
		if (body.value.kind === 'number' && isNumericType(type)) {
			const bound = (text: string): NumberSymbol => {
				const value = exact(text)
				return { kind: 'number', linear: constantLinear(value.n), scale: value.scale }
			}
			const checks: LinearFormula[] = []
			const min = numericBound(type, 'min')
			const max = numericBound(type, 'max')
			if (min !== undefined) {
				const [x, y] = aligned(bound(min), body.value)
				checks.push(lessOrEqual(x, y))
			}
			if (max !== undefined) {
				const [x, y] = aligned(body.value, bound(max))
				checks.push(lessOrEqual(x, y))
			}
			inRange = conjunction(checks)
		}
		// text 的公式超過 `maxLength` 或不符合 `pattern` 時求值失敗；區間分析看得出一定放得進的不用寫。
		if (body.value.kind === 'enum' && type.type === 'text' && !range.within) {
			if (bounded && !bounded.has(name)) {
				// 只看字面值，其他的值一律當成放得進（見 `bounded`）。
				inRange = disjunction(body.value.cases.filter(({ value }) => !literalTexts.includes(value) || fitsText(type, value, matcher) !== false)
					.map(({ when }) => when))
			}
			else {
				// 用一個 0/1 的變數代表「放得進」：同一個公式在前提裡要成立、在主張裡要不成立時馬上矛盾，不必把每個值拆開。不是 `bounded` 時一定有
				// `texts`（{@link textUseOf}）。
				const fits = inSet(variableLinear(fresh({ min: 0n, max: 1n }, ['formulas', name])))
				const condition = texts!.inRange(body.value, type, ['formulas', name])
				constraints.push(anyOf(allOf(fits, condition), allOf(negate(fits), negate(condition))))
				inRange = fits
			}
		}
		if (!expanded) {
			inRange = anyOf(negate(present), inRange)
			return { value: body.value, present, bodyOk: body.ok, inRange, ok: allOf(body.ok, inRange) }
		}
		// 展開出來的定義：讀一個欄位要整筆求得出值，一層層讀下去時同樣的條件會乘上欄位數，所以先整理過（named）。區間分析看得出一定在範圍裡的不寫。
		const given = named(present, ['formulas', name])
		const bodyOk = named(body.ok, ['formulas', name])
		const { within, allowed } = range
		inRange = within ? TRUE : anyOf(negate(given), inRange)
		// 有 `onlyIf` 的有值時，看的欄位要是那幾個值之一。
		const condition = onlyIfOf(type)
		if (condition && !allowed) {
			const governor = sibling(condition.key)
			const chosen = named(allOf(governor.present, disjunction((governor.value as EnumSymbol).cases.filter(({ value }) => condition.values.includes(value))
				.map(({ when }) => when))), ['formulas', name])
			inRange = allOf(inRange, anyOf(negate(given), chosen))
		}
		return { value: body.value, present: given, bodyOk, inRange, ok: allOf(bodyOk, inRange) }
	}

	/** 這幾個 0/1 都是 1 時 `a` 不超過 `b`。最後才拆：多半只用得到其中一兩筆的（寫成 big-M 的不等式時，放鬆問題幾乎沒有限制，量過比較慢）。 */
	function atMost(bits: readonly Linear[], a: Linear, b: Linear): LinearFormula {
		return splitLast(whenAll(bits, lessOrEqual(a, b)))
	}

	/**
	 * `collect` 符合的每一筆的先後。每一層都平手的照來源的位置排，所以一定有先後，不管求不求得出值都有解。
	 * - `rank`：排在第幾筆，從 0 起算（沒有符合的沒有意義），寫成 0/1 的和：排在它前面的有幾筆。
	 * - `precedes`：這幾個 0/1 都是 1 時（兩筆一定都符合），`a` 排在 `b` 前面。
	 * - `tied`：兩筆（前面的先寫）每一層都平手；先後固定時沒有平手的。
	 *
	 * 來源已經照第一層排好、或沒有寫 `orderBy` 時先後是固定的，不用新的變數；其他的每兩筆比一次。`before` 是 `a` 排在 `b` 前面的 0/1，照來源的名次排時沒有。
	 */
	interface Ranking { readonly before?: (a: number, b: number) => Linear, readonly rank: (index: number) => Linear, readonly precedes: (bits: readonly Linear[], a: number, b: number) => LinearFormula, readonly tied: (i: number, j: number) => Linear }
	function ranking(node: ExpressionCollect, { items, kept, layers }: Pick<ReturnType<typeof arranged>, 'items' | 'kept' | 'layers'>, path: SourcePath): Ranking {
		const name = listName(node.list)
		const from = derived.get(name)
		const type = listType(definition, name)!
		const own = lists.get(name)
		const identity = identityOf(type)
		const integer = identity !== undefined && !type.inside && type.fields[identity]!.type === 'integer'
		const sorted: Sorted | undefined = from ? from.sorted : own && integer && sortable(name) ? { field: identity, step: stepOf(own.slots, identity) } : undefined
		// 照排好的那個欄位的那一層：值一定不同，它就是照來源的位置，後面的層都用不到。
		const orderBy = node.orderBy ?? []
		const last = orderBy.findIndex(({ by }) => sorted !== undefined && 'field' in by && by.follow === undefined && by.field === sorted.field && (by.of === undefined || by.of === node.as))
		const step = last < 0 ? 1 : sorted!.step * (orderBy[last]!.direction === 'desc' ? -1 : 1)
		if (last === 0 || (orderBy.length === 0 && !from)) {
			return {
				before: (a, b) => (step > 0 ? a < b : a > b) ? ONE : ZERO,
				rank: index => total(kept.filter((_, other) => step > 0 ? other < index : other > index)),
				precedes: (bits, a, b) => (step > 0 ? a < b : a > b) ? TRUE : lessThan(total(bits), constantLinear(BigInt(bits.length))),
				tied: () => ZERO,
			}
		}
		const all = last > 0 ? layers.slice(0, last) : from && placedLast(type, node) ? [...layers, { scale: 0, keys: items.map(({ item }) => placeOf(item)), unique: true }] : layers
		if (all.length === 1 && from && layers.length === 0 && node.where === undefined) {
			const { keys } = all[0]!
			return { rank: index => keys[index]!, precedes: (bits, a, b) => atMost(bits, addLinear(keys[a]!, ONE), keys[b]!), tied: () => ZERO }
		}
		expand(path, items.length * items.length * all.length)
		const pairs = items.map((_, j) => items.slice(0, j)
			.map((_, i) => {
				// 名詞存在的筆排在前面，後面的存在時前面的一定存在。
				let still = node.where === undefined && !from && !type.inside ? kept[j]! : combineBits('intersect', kept[i]!, kept[j]!, path)
				let [before, after] = [ZERO, ZERO]
				for (const { keys, unique } of all) {
					const [x, y] = [keys[i]!, keys[j]!]
					const less = bitAt(path)
					const equal = unique ? ZERO : bitAt(path)
					const greater = addLinear(addLinear(still, less, -1n), equal, -1n)
					constraints.push(
						lessOrEqual(addLinear(less, equal), still),
						atMost([less], addLinear(x, ONE), y),
						atMost([greater], addLinear(y, ONE), x),
						...(unique ? [] : [atMost([equal], x, y), atMost([equal], y, x)]),
					)
					before = addLinear(before, less)
					after = addLinear(after, greater)
					still = equal
				}
				return { before: step > 0 ? addLinear(before, still) : before, after: step > 0 ? after : addLinear(after, still), tied: last > 0 ? ZERO : still }
			}))
		const before = (a: number, b: number): Linear => a < b ? pairs[b]![a]!.before : pairs[a]![b]!.after
		return {
			before,
			rank: index => total(items.flatMap((_, other) => other === index ? [] : [before(other, index)])),
			precedes: (bits, a, b) => lessThan(total(bits), addLinear(before(a, b), constantLinear(BigInt(bits.length)))),
			tied: (i, j) => pairs[j]![i]!.tied,
		}
	}
	/** {@link increasing} 往哪一邊排。 */
	function stepOf(slots: readonly Slot[], identity: string): 1 | -1 {
		const bounds = slots.length > 0 ? variables[slots[0]!.variables[identity]!]! : {}
		return bounds.max === undefined || bounds.min !== undefined ? 1 : -1
	}

	/** 清單公式的一份 `collect` 翻好的：來源的每一筆是結果的一筆，`picked` 是有沒有留下來。`oks` 都成立時這一份求得出值，`ranked` 是這一份裡面的先後。 */
	interface EncodedPart { readonly picked: readonly Linear[], readonly rows: readonly Readonly<Record<string, EncodedFormula>>[], readonly oks: readonly LinearFormula[], readonly ranked: () => Ranking }
	function encodePart(name: string, type: ListFormula['type'], part: ListPart, ranges: ListRange['cells']): EncodedPart {
		const { cells, needs, needsAt, at } = part
		const node = part.node as ExpressionCollect
		const path: SourcePath = ['formulas', name]
		const from = arranged(node, at, undefined)
		const { items, kept } = from
		const oks: LinearFormula[] = [from.ok, ...needs.map((need, index) => operandOf(need as ExpressionNode, [...needsAt, index], undefined).ok)]
		const limit = node.limit && numberOf(node.limit, [...at, 'limit'], undefined)
		if (limit)
			oks.push(limit.ok, lessOrEqual(ZERO, limit.value.linear))
		const unit = TEN ** BigInt(limit?.value.scale ?? 0)
		const bounds = limit && extent(limit.value.linear, variable => variables[variable]!)
		/** `limit` 一定不會截到任何一筆。 */
		const whole = !limit || (bounds!.min !== undefined && bounds!.min >= BigInt(items.length) * unit)
		let ranks: Ranking | undefined
		const ranked = (): Ranking => ranks ??= ranking(node, from, at)
		const picked = whole ? kept : items.map(() => bitAt(path))
		if (limit && !whole) {
			// 留下來的剛好是這兩件事決定的：筆數是符合的筆數和 `limit` 較小的那一個，而且沒有留下來的不會排在留下來的前面。
			expand(at, items.length * items.length)
			const [size, top] = [scaleLinear(total(picked), unit), limit.value.linear]
			constraints.push(
				...picked.map((bit, index) => lessOrEqual(bit, kept[index]!)),
				bounds!.min !== undefined && bounds!.min >= 0n ? lessOrEqual(size, top) : anyOf(lessOrEqual(size, top), lessOrEqual(size, ZERO)),
				anyOf(lessOrEqual(top, size), lessOrEqual(total(kept), total(picked))),
				...picked.flatMap((bit, b) => picked.flatMap((other, a) => a === b
					? []
					: [ranked()
							.precedes([other, kept[b]!, addLinear(ONE, bit, -1n)], a, b)])),
			)
		}
		const encoded = items.map(inner => Object.fromEntries(Object.entries(cells)
			.map(([field, cell]) => [field, encodeNode(cell as ExpressionNode, [...at, 'of', 'record', field], inner)] as const)))
		const rows = encoded.map((row) => {
			const found = new Map<string, EncodedFormula>()
			const settle = (field: string): EncodedFormula => {
				const cell = found.get(field) ?? settled(cellType(definition, type, field), row[field]!, ranges[field]!, name, true, settle)
				found.set(field, cell)
				return cell
			}
			return Object.fromEntries(Object.keys(cells)
				.map(field => [field, settle(field)] as const))
		})
		oks.push(...rows.flatMap((row, index) => Object.values(row)
			.map(cell => whenAll([picked[index]!], cell.bodyOk))))
		oks.push(...agreed(type, part, encoded, picked, whole, ranked, at))
		return { picked, rows, oks, ranked }
	}
	/** 每一份的同一個欄位換成同樣的小數位數，和名詞的欄位一樣；讀清單的運算自己也會對齊。 */
	function alignedParts(rows: readonly Readonly<Record<string, EncodedFormula>>[]): readonly Readonly<Record<string, EncodedFormula>>[] {
		const scales = new Map<string, number>()
		for (const row of rows) {
			for (const [field, { value }] of Object.entries(row)) {
				if (value.kind === 'number')
					scales.set(field, Math.max(scales.get(field) ?? 0, value.scale))
			}
		}
		return rows.map(row => Object.fromEntries(Object.entries(row)
			.map(([field, cell]) => {
				const { value } = cell
				const scale = scales.get(field)
				return [field, value.kind === 'number' && scale !== undefined && value.scale < scale ? { ...cell, value: { kind: 'number', linear: scaleLinear(value.linear, TEN ** BigInt(scale - value.scale)), scale } } : cell] as const
			})))
	}
	/**
	 * 清單公式：每一份各自翻好再接起來，識別值、筆數和位置看整份。沒有留下來的欄位照樣有值（和名詞裡不存在的筆相同），用到的地方都先看有沒有留下來。
	 */
	function encodeList(name: string, formula: ListFormula): void {
		const { type } = formula
		const path: SourcePath = ['formulas', name]
		const range = raw.lists.get(name)!
		const parts = formula.parts.map(part => encodePart(name, type, part, range.cells))
		const oks = parts.flatMap(part => part.oks)
		const picked = parts.flatMap(part => part.picked)
		const rows = alignedParts(parts.flatMap(part => part.rows))
		/** 每一筆是哪一份的第幾筆。 */
		const origins = parts.flatMap((part, index) => part.picked.map((_, own) => ({ index, own })))
		const at: SourcePath = parts.length === 1 ? formula.parts[0]!.at : [...path, 'expression']

		const inRange: LinearFormula[] = rows.flatMap((row, index) => Object.values(row)
			.map(cell => whenAll([picked[index]!], cell.inRange)))
		const { identity } = type
		if (identity !== undefined) {
			const kept = formula.parts.map(part => partKeepsIdentity(definition, type, part))
			const pairs = rows.flatMap((_, j) => rows.slice(0, j)
				.flatMap((_, i) => origins[i]!.index === origins[j]!.index && kept[origins[j]!.index] ? [] : [[i, j] as const]))
			// 每兩筆比一次；大小照整份的筆數算。
			if (kept.length > 1 || !kept[0])
				expand(at, rows.length * rows.length)
			inRange.push(...pairs.map(([i, j]) => whenAll([picked[i]!, picked[j]!], negate(matching(rows[i]![identity]!.value, rows[j]![identity]!.value, at, undefined)))))
		}
		if (type.maxItems !== undefined && rows.length > type.maxItems)
			inRange.push(lessOrEqual(total(picked), constantLinear(BigInt(type.maxItems))))

		/** 排在第幾筆：前面每一份留下來的筆數，加上在自己這一份裡的名次。 */
		const rankOf = (item: number): Linear => {
			const { index, own } = origins[item]!
			const rank = parts[index]!.ranked()
				.rank(own)
			return index === 0
				? rank
				: addLinear(total(parts.slice(0, index)
						.flatMap(part => part.picked)), rank)
		}
		/** `a` 排在 `b` 前面的 0/1：不同的兩份照 `args` 的順序；同一份照來源的名次排時沒有。 */
		const beforeOf = (a: number, b: number): Linear | undefined => {
			const [x, y] = [origins[a]!, origins[b]!]
			return x.index === y.index
				? parts[x.index]!.ranked()
						.before?.(x.own, y.own)
				: x.index < y.index ? ONE : ZERO
		}
		const fields = scalarFields(definition, type)
		const most = Math.max(0, Math.min(rows.length, range.most ?? rows.length) - 1)
		const places = new Map<number, Linear>()
		const place = (index: number): Linear => {
			const known = places.get(index)
			if (known)
				return known
			const rank = rankOf(index)
			const { min, max } = extent(rank, variable => variables[variable]!)
			let found = rank
			// 沒有留下來的名次可能超出值域分析說的範圍，直接用的話用到它的輔助變數會放不進去。
			if (min === undefined || max === undefined || min < 0n || max > BigInt(most)) {
				found = variableLinear(fresh({ min: 0n, max: BigInt(most) }, at))
				constraints.push(atMost([picked[index]!], rank, found), atMost([picked[index]!], found, rank))
			}
			places.set(index, found)
			// 先後和名次一致：從名次的和也推得出來，但是要拆很多種情況。
			for (const [other, known] of places) {
				if (other !== index) {
					for (const [a, b, first, second] of [[other, index, known, found], [index, other, found, known]] as const) {
						const before = beforeOf(a, b)
						if (before && constantBit(before) !== 0n)
							constraints.push(atMost([picked[a]!, picked[b]!, before], addLinear(first, ONE), second))
					}
				}
			}
			return found
		}
		const slots = rows.map((cells, index): Slot => ({
			list: name,
			position: index,
			fields,
			variables: {},
			given: {},
			cells,
			place: () => place(index),
			present: [...picked[index]!.terms.keys()][0]!,
		}))
		// 接起來之後不是照同一個欄位排好的。
		const sorted = parts.length === 1 ? sortedCell(formula.parts[0]!) : undefined
		derived.set(name, { slots, ...(sorted ? { sorted } : {}) })
		const [bodyOk, fits] = [named(conjunction(once(oks)), path), named(conjunction(once(inRange)), path)]
		// 清單公式沒有單一的值，只有「求不求得出值」。
		formulas.set(name, { value: { kind: 'boolean', truth: TRUE }, present: TRUE, bodyOk, inRange: fits, ok: allOf(bodyOk, fits) })
	}
	/** 來源照哪個欄位排好，結果直接取它的那個欄位也排好了：留下來的筆先後不變。 */
	function sortedCell({ source, node, cells }: ListPart): Sorted | undefined {
		const type = listType(definition, source)!
		const identity = identityOf(type)
		const own = lists.get(source)
		const sorted = derived.get(source)?.sorted ?? (own && identity !== undefined && !type.inside && type.fields[identity]!.type === 'integer' && sortable(source) ? { field: identity, step: stepOf(own.slots, identity) } : undefined)
		const field = sorted && Object.keys(cells)
			.find((key) => {
				const cell = bare(cells[key]!)
				return 'field' in cell && cell.follow === undefined && cell.field === sorted.field && (cell.of === undefined || cell.of === node.as)
			})
		return sorted && field !== undefined ? { field, step: sorted.step } : undefined
	}
	/** 並列的要算出同樣的結果（清單公式的 `ORDER_TIED`）：`limit` 切到的，和型別有 `ordered` 時留下來的。 */
	function agreed(type: ListFormula['type'], part: ListPart, rows: readonly Readonly<Record<string, Encoded>>[], picked: readonly Linear[], whole: boolean, ranked: () => ReturnType<typeof ranking>, path: SourcePath): readonly LinearFormula[] {
		if ((whole && !type.ordered) || rows.length <= 1 || partNeverTies(definition, part))
			return []
		const { node, cells } = part
		const by = new Set((node.orderBy ?? []).map(key => JSON.stringify(key.by)))
		// 和這一筆無關的、就是某一層排序的，並列時一定相同。
		const fields = Object.keys(cells)
			.filter(field => !sameForAll(cells[field]!) && !by.has(JSON.stringify(cells[field])))
		expand(path, rows.length * rows.length * fields.length)
		const equal = (a: Encoded, b: Encoded): LinearFormula => allOf(
			anyOf(allOf(a.present, b.present), allOf(negate(a.present), negate(b.present))),
			a.value && b.value ? anyOf(negate(a.present), matching(a.value, b.value, path, undefined)) : TRUE,
		)
		return rows.flatMap((row, j) => rows.slice(0, j)
			.flatMap((other, i) => {
				const tied = ranked()
					.tied(i, j)
				if (constantBit(tied) === 0n)
					return []
				// 平手時前面的先留下來。求不出值的並列也算不出一不一樣，所以沒有留下來的那一筆也要求得出值。
				const same = conjunction([...fields.map(field => equal(other[field]!, row[field]!)), ...Object.values(row)
					.map(cell => cell.ok)])
				const crossing = whole ? [] : [whenAll([tied, picked[i]!, addLinear(ONE, picked[j]!, -1n)], same)]
				return [...crossing, ...(type.ordered ? [whenAll(whole ? [tied] : [tied, picked[j]!], same)] : [])]
			}))
	}

	texts?.finish()

	// 「其他的值」換回輸入：和字面值都不同、彼此不同的短字串（`0`、`1`……，跳過字面值）。
	const otherStrings = new Map<string, string>()
	for (let candidate = 0; otherStrings.size < others.length; candidate++) {
		const text = candidate.toString(36)
		if (!literalTexts.includes(text))
			otherStrings.set(others[otherStrings.size]!, text)
	}

	function scalarInput(type: ExpressionScalarType, model: readonly bigint[], variable: number, shown: ReadonlyMap<string, string>): ExpressionInputScalar {
		const value = model[variable]!
		if (type.type === 'boolean')
			return value === 1n
		if (type.type === 'enum')
			return type.values[Number(value)]!
		if (type.type === 'text') {
			const text = (texts ? texts.valuesOf(type) : textValues(type))[Number(value)]!
			return shown.get(text) ?? text
		}
		if (type.type === 'set')
			return type.values.filter((_, index) => model[variable + index] === 1n)
		return shownNumber(timeOf(type), canonicalDecimal(fromUnits(value, scaleOf(type))))!
	}

	function known(inputs: ExpressionInputs): ReadonlyMap<number, bigint> {
		const values = new Map<number, bigint>()
		// 不是字面值的文字依序用一個標記，同樣的文字用同一個。純量的名詞照建變數的順序先配，第 k 個只會用到前 k 個標記（見 scalarVariable）。
		const markers = new Map<string, string>()
		const marked = (text: string): string => {
			if (texts ? texts.literal(text) : literalTexts.includes(text))
				return text
			if (!markers.has(text))
				markers.set(text, others[markers.size]!)
			return markers.get(text)!
		}
		const put = (into: Map<number, bigint>, type: ExpressionScalarType, variable: number, value: ExpressionInputScalar): void => {
			if (type.type === 'set')
				type.values.forEach((item, index) => into.set(variable + index, (value as readonly string[]).includes(item) ? 1n : 0n))
			else if (type.type === 'boolean')
				into.set(variable, value === true ? 1n : 0n)
			else if (type.type === 'enum')
				into.set(variable, BigInt(type.values.indexOf(value as string)))
			else if (type.type === 'text')
				into.set(variable, BigInt((texts ? texts.valuesOf(type) : textValues(type)).indexOf(marked(value as string))))
			else
				into.set(variable, toUnits(secondsOf(timeOf(type), value as string)!, scaleOf(type))!)
		}
		for (const [name, { type, variable, given }] of scalars) {
			const value = inputs[name] as ExpressionInputScalar | null
			if (given !== undefined)
				values.set(given, value === null ? 0n : 1n)
			if (value !== null)
				put(values, type, variable, value)
		}
		/** 每一筆放在哪一組變數，照輸入裡的順序；裡面的清單要知道外面那一筆放在哪裡。 */
		const placements = new Map<string, readonly (Slot | undefined)[]>()
		const placeItems = (name: string, rows: readonly (readonly [number, Readonly<Record<string, ExpressionInputScalar>>])[], fields: Fields, slots: readonly Slot[], places: (Slot | undefined)[]): void => {
			const identity = identityOf(listType(definition, name)!)
			// 每個欄位的值先從 0 開始編號（集合有好幾個），照識別值的變數排好（{@link increasing}）之後才知道是哪一筆的變數；看順序的清單照輸入的順序。
			const placed = rows.map(([index, row]) => ({ index, cells: new Map(Object.keys(fields)
				.map((field) => {
					const cell = new Map<number, bigint>()
					if (row[field] !== undefined)
						put(cell, fields[field]!, 0, row[field])
					return [field, cell] as const
				})) }))
			if (identity !== undefined && sortable(name)) {
				const bounds = slots.length > 0 ? variables[slots[0]!.variables[identity]!]! : {}
				const direction = bounds.max === undefined || bounds.min !== undefined ? 1 : -1
				const at = (entry: typeof placed[number]): bigint => entry.cells.get(identity)!.get(0)!
				placed.sort((a, b) => at(a) < at(b) ? -direction : direction)
			}
			for (const [index, slot] of slots.entries()) {
				values.set(slot.present, index < placed.length ? 1n : 0n)
				if (index < placed.length)
					places[placed[index]!.index] = slot
				for (const [field, cell] of placed[index]?.cells ?? []) {
					if (slot.given[field] !== undefined)
						values.set(slot.given[field], cell.size === 0 ? 0n : 1n)
					cell.forEach((value, offset) => values.set(slot.variables[field]! + offset, value))
				}
			}
		}
		for (const [name, { fields, slots }] of lists) {
			const rows = [...(inputs[name] as readonly Readonly<Record<string, ExpressionInputScalar>>[]).entries()]
			const places: (Slot | undefined)[] = []
			placements.set(name, places)
			const { inside: around } = listType(definition, name)!
			if (!around) {
				placeItems(name, rows, fields, slots, places)
				continue
			}
			const own = groupedByOwner(rows, ([, row]) => Number(row[OWNER]))
			const owners = placements.get(around.list)!
			for (const owner of lists.get(around.list)!.slots)
				placeItems(name, own.get(owners.indexOf(owner)) ?? [], fields, slots.filter(slot => slot.owner === owner), places)
		}
		return values
	}

	return {
		variables,
		constraints,
		formulas,
		predicates,
		known,
		nested,
		costly: orderRead || collects.length > 0,
		inputs: (model) => {
			const shown = texts ? texts.texts(model) : otherStrings
			/** 存在的筆在輸入裡是第幾筆。 */
			const positions = new Map<Slot, number>()
			const existing = (slots: readonly Slot[]): readonly Slot[] => {
				const found = slots.filter(entry => model[entry.present] === 1n)
				found.forEach((entry, index) => positions.set(entry, index))
				return found
			}
			return Object.fromEntries([
				...[...scalars].map(([name, { type, variable, given }]) => [name, given !== undefined && model[given] === 0n ? null : scalarInput(type, model, variable, shown)] as const),
				...[...lists].map(([name, { fields, slots }]) => [name, existing(slots)
					.map(entry => ({
						...Object.fromEntries(Object.keys(fields)
							.filter(field => entry.given[field] === undefined || model[entry.given[field]] === 1n)
							.map(field => [field, scalarInput(fields[field]!, model, entry.variables[field]!, shown)] as const)),
						// 外面的清單先寫好，才知道這一筆屬於第幾筆。
						...(entry.owner ? { [OWNER]: String(positions.get(entry.owner)) } : {}),
					}))] as const),
			])
		},
	}
}
