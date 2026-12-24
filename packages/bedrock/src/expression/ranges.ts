// 區間分析（D345 第 1 點）：從名詞的型別和範圍，對運算式做區間的抽象解釋，算出每個公式、Predicate 可能的值。
// 分析是 sound 的：求值成功時的值一定在算出的值域裡；值域可能比實際的大，所以可能證不出，但不會證錯。
// 端點是精確十進位，不經過 JS number。
import type { Exact } from './arithmetic'
import type { CompiledExpression } from './definition'
import type { FollowStep, ListFormula, ListPart, Reach } from './lists'
import type { ExpressionComparisonOperator, ExpressionListSource, ExpressionLiteral, ExpressionNode, ExpressionPredicate, ExpressionScalarType } from './types'
import { add, compare, divide, exact, multiply, rescale, subtract } from './arithmetic'
import { cellType, entering, followSteps, itemLimit, keepsIdentity, listFormulaOf, listType, neverTies, partNeverTies, readFrom } from './lists'
import { matchesPattern, spend } from './pattern'
import { listName, notLowered, onlyIfOf } from './records'
import { compareText, foldText, textLength } from './text'
import { isNumericType, numericBound, numericLiteral } from './time'

/** 數值的值域：閉區間，沒有寫的一端是無界。 */
export interface NumberRange {
	readonly kind: 'number'
	readonly lower?: Exact
	readonly upper?: Exact
}
/** boolean 的值域：可能是 true、可能是 false。 */
export interface TruthRange {
	readonly kind: 'boolean'
	readonly mayBeTrue: boolean
	readonly mayBeFalse: boolean
}
/** enum 的值域：可能的值。 */
export interface EnumRange {
	readonly kind: 'enum'
	readonly values: readonly string[]
}
/**
 * text 的值域（D467 (1)）：`values` 是可能的值（只有字面值和它們的 `if`、`foldCase` 才知道），`maxLength` 是最長幾個字元，`pattern`
 * 是一定符合的樣式（D497）；沒寫的是不知道。
 * duration、instant 是數值（秒數）。
 */
export interface TextRange {
	readonly kind: 'text'
	readonly values?: readonly string[]
	readonly maxLength?: number
	readonly pattern?: string
}
/** 集合的值域（D466）：可以放進集合的值。 */
export interface SetRange {
	readonly kind: 'set'
	readonly values: readonly string[]
}
/** 一定沒有值的運算式（`{ absent: true }`，D498 (1)）沒有值域；它不會是運算元（型別檢查）。 */
export interface NoRange {
	readonly kind: 'none'
}
export type ValueRange = NumberRange | TruthRange | EnumRange | TextRange | SetRange | NoRange

/** 一個運算式的分析結果：有值時的值域，以及求值會不會失敗（除以 0、讀到沒有的值、引用的公式超出宣告的範圍）。 */
export interface Analyzed<T> {
	readonly range: T
	readonly mayFail: boolean
	/** 求值成功而沒有值的可能（D498 (1)）；沒寫是一定有值。 */
	readonly mayBeAbsent?: boolean
	/** 求值成功而且有值的可能；沒寫是可能。 */
	readonly mayBePresent?: boolean
}

/** 有沒有值的可能，寫成兩個都有的欄位。 */
function presence(item: Analyzed<ValueRange>): { readonly mayBeAbsent: boolean, readonly mayBePresent: boolean } {
	return { mayBeAbsent: item.mayBeAbsent === true, mayBePresent: item.mayBePresent !== false }
}

export interface FormulaRange {
	/** 運算式本身的值域，還沒和宣告的範圍比。 */
	readonly body: ValueRange
	/** 引用這個公式時的值域。 */
	readonly value: ValueRange
	/** 運算式的值域整個落在宣告的範圍裡。 */
	readonly within: boolean
	/** 有 `onlyIf` 的公式（展開 `record` 之後）：有值時條件一定成立。沒有 `onlyIf` 的一定是。 */
	readonly allowed: boolean
	/** 求這個公式可能失敗。 */
	readonly mayFail: boolean
	/** 引用這個公式時有沒有值（{@link Analyzed}）；只有 `optional` 的公式會沒有值。 */
	readonly mayBeAbsent: boolean
	readonly mayBePresent: boolean
}

/** 清單公式的一個欄位；接起來的（`concat`）是每一份的合起來。 */
export type CellRange = Omit<FormulaRange, 'body' | 'mayFail'>
/** 清單公式的每一筆：`cells` 是每個欄位（規則和公式相同，引用是讀這一筆的欄位），`most` 是最多幾筆。 */
export interface ListRange {
	readonly cells: Readonly<Record<string, CellRange>>
	readonly most?: number
}

export interface RangeAnalysis {
	/** 清單公式也在裡面：沒有值域（`none`），`within` 是每個欄位放得進去、識別值不重複、筆數不超過 `maxItems`。 */
	readonly formulas: ReadonlyMap<string, FormulaRange>
	readonly lists: ReadonlyMap<string, ListRange>
	readonly predicates: ReadonlyMap<string, Analyzed<TruthRange>>
	/** 任意一個運算式的值域；在逐筆求值的地方時要給那個 list 名詞。 */
	readonly node: (node: ExpressionNode, list?: Reach<string>) => ValueRange
	/** 任意一個運算式的值域和會不會失敗。運算式可以不在定義裡（例如改過一處的複本），引用的公式照這份定義的。 */
	readonly analyzed: (node: ExpressionNode, list?: Reach<string>) => Analyzed<ValueRange>
	/** 任意一個條件可能的真假和會不會失敗。 */
	readonly truth: (predicate: ExpressionPredicate, list?: Reach<string>) => Analyzed<TruthRange>
}

/**
 * 兩種算法差在引用公式的地方，和 `checked` 的 `required`：
 * - `refined`：求值成功時的值域。公式求值成功時值一定在宣告的範圍裡，所以引用它的地方用「運算式的值域和宣告的範圍的交集」。
 * - `raw`：不管求值成不成功，照運算式算出來的值域；引用公式的地方用運算式的值域。線性整數算術的編碼用它給輔助變數定界：
 *   沒有被選到的 `if` 分支也會算，那裡引用的公式可能超出宣告的範圍。有沒有值也一樣：編碼把「一定要有值」的（必填的公式、`checked` 的 `required`）
 *   一律當成有值，沒有值寫在「求值成不成功」裡，所以這裡要說它可能有值，就算求值一定失敗。否則 `isPresent` 變成不可能成立，條件讀到它的 `if` 只拿到
 *   一支的界，另一支的值放不進去。
 */
export type RangeMode = 'raw' | 'refined'

/** 區間的端點：有限的值，或 -1（負無限大）、1（正無限大）。 */
type End = Exact | -1 | 1

const ZERO: Exact = { n: 0n, scale: 0 }
const UNKNOWN: TruthRange = { kind: 'boolean', mayBeTrue: true, mayBeFalse: true }

function lowerEnd(range: NumberRange): End {
	return range.lower ?? -1
}

function upperEnd(range: NumberRange): End {
	return range.upper ?? 1
}

function sign(end: End): -1 | 0 | 1 {
	return typeof end === 'number' ? end : end.n < 0n ? -1 : end.n > 0n ? 1 : 0
}

function order(a: End, b: End): number {
	if (typeof a === 'number')
		return typeof b === 'number' ? a - b : a
	return typeof b === 'number' ? -b : compare(a, b)
}

function least(ends: readonly End[]): End {
	return ends.reduce((best, end) => order(end, best) < 0 ? end : best)
}

function greatest(ends: readonly End[]): End {
	return ends.reduce((best, end) => order(end, best) > 0 ? end : best)
}

function between(lower: End, upper: End): NumberRange {
	return { kind: 'number', ...(typeof lower === 'number' ? {} : { lower }), ...(typeof upper === 'number' ? {} : { upper }) }
}

/** 型別宣告的值域。 */
export function typeRange(type: ExpressionScalarType): ValueRange {
	switch (type.type) {
		case 'boolean':
			return UNKNOWN
		case 'enum':
			return { kind: 'enum', values: type.values }
		case 'text':
			return { kind: 'text', ...(type.maxLength === undefined ? {} : { maxLength: type.maxLength }), ...(type.pattern === undefined ? {} : { pattern: type.pattern }) }
		case 'set':
			return { kind: 'set', values: type.values }
		default: {
			const min = numericBound(type, 'min')
			const max = numericBound(type, 'max')
			return { kind: 'number', ...(min === undefined ? {} : { lower: exact(min) }), ...(max === undefined ? {} : { upper: exact(max) }) }
		}
	}
}

/** 四個角的運算結果包住整個區間的結果：乘法對每一邊單調，除數不含 0 時除法也是，捨入是單調的。 */
function corners(a: NumberRange, b: NumberRange, combine: (x: End, y: End) => End): NumberRange {
	const ends = [lowerEnd(a), upperEnd(a)].flatMap(x => [lowerEnd(b), upperEnd(b)].map(y => combine(x, y)))
	return between(least(ends), greatest(ends))
}

/** 0 乘無限大當成 0：另一邊是有限的 0 時乘積就是 0，其他的角會包住趨近的值。 */
function multiplyEnds(x: End, y: End, finish: (value: Exact) => Exact): End {
	if (typeof x !== 'number' && typeof y !== 'number')
		return finish(multiply(x, y))
	const direction = sign(x) * sign(y)
	return direction === 0 ? ZERO : direction as -1 | 1
}

/** 除數不含 0。除以無限大當成 0：商趨近 0 但正負號不變，捨入之後不會越過 0。 */
function divideEnds(x: End, y: End, finish: (a: Exact, b: Exact) => Exact): End {
	if (typeof y === 'number')
		return ZERO
	return typeof x === 'number' ? (x * sign(y)) as -1 | 1 : finish(x, y)
}

function join(a: ValueRange, b: ValueRange): ValueRange {
	if (a.kind === 'none' || b.kind === 'none')
		return a.kind === 'none' ? b : a
	if (a.kind === 'number')
		return between(least([lowerEnd(a), lowerEnd(b as NumberRange)]), greatest([upperEnd(a), upperEnd(b as NumberRange)]))
	if (a.kind === 'boolean')
		return { kind: 'boolean', mayBeTrue: a.mayBeTrue || (b as TruthRange).mayBeTrue, mayBeFalse: a.mayBeFalse || (b as TruthRange).mayBeFalse }
	if (a.kind === 'text') {
		const other = b as TextRange
		const lengths = [a.maxLength, other.maxLength]
		return {
			kind: 'text',
			...(a.values && other.values ? { values: [...new Set([...a.values, ...other.values])].sort() } : {}),
			...(lengths.every(length => length !== undefined) ? { maxLength: Math.max(...lengths as number[]) } : {}),
			...(a.pattern !== undefined && a.pattern === other.pattern ? { pattern: a.pattern } : {}),
		}
	}
	return { kind: a.kind, values: [...new Set([...a.values, ...(b as EnumRange | SetRange).values])] } as EnumRange | SetRange
}

/** 一段文字和一個樣式最多比對幾步。每次各算各的，結果才和算值域的順序無關。 */
const MAX_VALUE_STEPS = 200_000

/** 文字符不符合樣式；步數不夠時不知道，值域照可能符合、也可能不符合算。 */
function fits(pattern: string, value: string): boolean | undefined {
	return spend({ left: MAX_VALUE_STEPS }, () => matchesPattern(pattern, value))
}

/** 求值成功時 text 公式的值域：可能的值只留放得進宣告的型別的（一個都放不進時求不出值，照原樣），長度不超過 `maxLength`，符合 `pattern`。 */
function narrowed(body: TextRange, type: Extract<ExpressionScalarType, { type: 'text' }>): TextRange {
	const kept = body.values?.filter(value => (type.maxLength === undefined || textLength(value) <= type.maxLength) && (type.pattern === undefined || fits(type.pattern, value) !== false))
	const values = kept && kept.length > 0 ? kept : body.values
	const longest = Math.min(body.maxLength ?? Number.POSITIVE_INFINITY, type.maxLength ?? Number.POSITIVE_INFINITY)
	const pattern = type.pattern ?? body.pattern
	return { kind: 'text', ...(values ? { values } : {}), ...(Number.isFinite(longest) ? { maxLength: longest } : {}), ...(pattern === undefined ? {} : { pattern }) }
}

/** 一段文字一定符合、一定不符合這個樣式嗎（D497）：看得出可能的值時逐個比，否則只有型別的樣式剛好是這一個時才知道。 */
function matching(range: TextRange, pattern: string): TruthRange {
	if (range.values) {
		const results = range.values.map(value => fits(pattern, value))
		return { kind: 'boolean', mayBeTrue: results.some(result => result !== false), mayBeFalse: results.some(result => result !== true) }
	}
	return { kind: 'boolean', mayBeTrue: true, mayBeFalse: range.pattern !== pattern }
}

/** 兩個值域之間可能的大小關係；boolean 和 enum 只有相等、不相等，不相等算在 `less`。 */
function relate(a: ValueRange, b: ValueRange): { less: boolean, equal: boolean, greater: boolean } {
	if (a.kind === 'number') {
		const other = b as NumberRange
		return {
			less: order(lowerEnd(a), upperEnd(other)) < 0,
			equal: order(lowerEnd(a), upperEnd(other)) <= 0 && order(lowerEnd(other), upperEnd(a)) <= 0,
			greater: order(upperEnd(a), lowerEnd(other)) > 0,
		}
	}
	if (a.kind === 'boolean') {
		const other = b as TruthRange
		return {
			less: (a.mayBeTrue && other.mayBeFalse) || (a.mayBeFalse && other.mayBeTrue),
			equal: (a.mayBeTrue && other.mayBeTrue) || (a.mayBeFalse && other.mayBeFalse),
			greater: false,
		}
	}
	// text 的值不知道時，先後和相等都有可能；知道時照碼位比（D497）。集合不會被比較（型別檢查）。
	if (a.kind === 'text') {
		const orders = (a.values ?? []).flatMap(x => ((b as TextRange).values ?? []).map(y => compareText(x, y)))
		const unknown = !a.values || !(b as TextRange).values
		return { less: unknown || orders.some(order => order < 0), equal: unknown || orders.includes(0), greater: unknown || orders.some(order => order > 0) }
	}
	const own = (a as EnumRange).values
	const values = (b as EnumRange).values
	return {
		less: own.some(x => values.some(y => x !== y)),
		equal: own.some(x => values.includes(x)),
		greater: false,
	}
}

function compared(operator: ExpressionComparisonOperator, a: ValueRange, b: ValueRange): TruthRange {
	const { less, equal, greater } = relate(a, b)
	switch (operator) {
		case 'eq':
			return { kind: 'boolean', mayBeTrue: equal, mayBeFalse: less || greater }
		case 'neq':
			return { kind: 'boolean', mayBeTrue: less || greater, mayBeFalse: equal }
		case 'lt':
			return { kind: 'boolean', mayBeTrue: less, mayBeFalse: equal || greater }
		case 'lte':
			return { kind: 'boolean', mayBeTrue: less || equal, mayBeFalse: greater }
		case 'gt':
			return { kind: 'boolean', mayBeTrue: greater, mayBeFalse: less || equal }
		case 'gte':
			return { kind: 'boolean', mayBeTrue: greater || equal, mayBeFalse: less }
	}
}

/** 接起來的幾份的同一個欄位：每一份可能的都可能。 */
function joinCells(a: CellRange, b: CellRange): CellRange {
	return {
		value: join(a.value, b.value),
		within: a.within && b.within,
		allowed: a.allowed && b.allowed,
		mayBeAbsent: a.mayBeAbsent || b.mayBeAbsent,
		mayBePresent: a.mayBePresent || b.mayBePresent,
	}
}

/** 算出每個公式、Predicate 的值域。照「被引用的先」的順序算，引用的地方直接查表，不沿著引用鏈遞迴。 */
export function analyzeRanges(compiled: CompiledExpression, mode: RangeMode): RangeAnalysis {
	const { definition } = compiled
	const formulas = new Map<string, FormulaRange>()
	const lists = new Map<string, ListRange>()
	const predicates = new Map<string, Analyzed<TruthRange>>()

	/** 逐筆的運算讀的清單最多幾筆；清單公式求值成功時也不超過宣告的 `maxItems`。 */
	function mostOf(name: string): number | undefined {
		const type = listType(definition, name)!
		const list = lists.get(name)
		if (!list)
			return itemLimit(type)
		const bounds = [list.most, mode === 'refined' ? type.maxItems : undefined].filter(bound => bound !== undefined)
		return bounds.length === 0 ? undefined : Math.min(...bounds)
	}
	/** 逐筆的運算最多讀到幾筆：裡面的清單只讀一筆的那一份時是 {@link mostOf}，讀接成的一整份（open-sets.ts）時是外面的每一筆各一份。 */
	function mostRead({ list, within }: { readonly list: ExpressionListSource, readonly within?: object }): number | undefined {
		const name = listName(list)
		const own = mostOf(name)
		const around = within ? undefined : listType(definition, name)!.inside
		if (!around || own === 0)
			return own
		const outer = mostRead({ list: around.list })
		return outer === 0 ? 0 : own === undefined || outer === undefined ? undefined : own * outer
	}
	/** 讀的是清單公式時，它求不出值，逐筆的運算也求不出值；就算是空的。 */
	function sourceFails(name: string): boolean {
		return lists.has(name) && formulas.get(name)!.mayFail
	}

	function numbers(nodes: readonly ExpressionNode[], list: Reach<string> | undefined): { ranges: NumberRange[], mayFail: boolean } {
		const analyzed = nodes.map(node => operand(node, list))
		return { ranges: analyzed.map(item => item.range as NumberRange), mayFail: analyzed.some(item => item.mayFail) }
	}

	/** 運算元：沒有值時求值失敗（D498 (1)）。 */
	function operand(node: ExpressionNode, list: Reach<string> | undefined): Analyzed<ValueRange> {
		const analyzed = analyzeNode(node, list)
		return { range: analyzed.range, mayFail: analyzed.mayFail || presence(analyzed).mayBeAbsent }
	}

	/**
	 * 集合的運算式依型別可以放的值（和 definition.ts 推的型別相同）：只看寫了哪些值，不看 `if` 走哪一支。空的 list 的 `intersectOver` 是這些值的
	 * 全部（D466），不管每一筆的值域化簡成多小。
	 */
	function universe(node: ExpressionNode, list: Reach<string> | undefined): readonly string[] {
		const type = 'noun' in node
			? definition.nouns[node.noun]!.type
			: 'formula' in node
				? definition.formulas![node.formula]!.type
				: 'field' in node ? (followSteps(definition, readFrom(node, list), node.field, node.follow) as { type: ExpressionScalarType }).type : undefined
		if (type)
			return (type as Extract<ExpressionScalarType, { type: 'set' }>).values
		if ('literal' in node)
			return (node.literal as Extract<ExpressionLiteral, { type: 'set' }>).values
		// 型別檢查保證是集合，剩下的只有 `if`、`coalesce`、集合的運算、逐筆的聯集、交集和 `collect`。
		if ('absent' in node)
			return []
		if ('op' in node && node.op === 'checked')
			return universe(node.arg, list)
		const { op } = node as { op: string }
		const perItem = op === 'unionOver' || op === 'intersectOver' || op === 'collect'
		const parts = op === 'if'
			? [(node as { then: ExpressionNode }).then, (node as { else: ExpressionNode }).else]
			: perItem ? [(node as { of: ExpressionNode }).of] : (node as { args: readonly ExpressionNode[] }).args
		const inner = perItem ? entering((node as { list: string }).list, node as { as?: string }, list) : list
		return [...new Set(parts.flatMap(part => universe(part, inner)))]
	}

	function analyzeNode(node: ExpressionNode, list: Reach<string> | undefined): Analyzed<ValueRange> {
		if ('literal' in node) {
			const literal = node.literal
			if (literal.type === 'boolean')
				return { range: { kind: 'boolean', mayBeTrue: literal.value, mayBeFalse: !literal.value }, mayFail: false }
			if (literal.type === 'enum')
				return { range: { kind: 'enum', values: [literal.value] }, mayFail: false }
			if (literal.type === 'text')
				return { range: { kind: 'text', values: [literal.value], maxLength: [...literal.value].length }, mayFail: false }
			if (literal.type === 'set')
				return { range: { kind: 'set', values: literal.values }, mayFail: false }
			const value = exact(numericLiteral(literal))
			return { range: { kind: 'number', lower: value, upper: value }, mayFail: false }
		}
		if ('absent' in node)
			return { range: { kind: 'none' }, mayFail: false, mayBeAbsent: true, mayBePresent: false }
		if ('noun' in node) {
			const type = definition.nouns[node.noun]!.type as ExpressionScalarType
			return { range: typeRange(type), mayFail: false, mayBeAbsent: type.optional === true }
		}
		if ('formula' in node) {
			const formula = formulas.get(node.formula)!
			return { range: formula.value, mayFail: formula.mayFail, mayBeAbsent: formula.mayBeAbsent, mayBePresent: formula.mayBePresent }
		}
		if ('field' in node) {
			const { steps, type } = followSteps(definition, readFrom(node, list), node.field, node.follow) as { steps: readonly FollowStep[], type: ExpressionScalarType }
			// 清單公式的欄位照算出來的值域；只有第一步可能是清單公式（ref 指到的都是名詞）。
			const cell = lists.get(steps[0]!.list)?.cells[steps[0]!.field]
			const optional = steps.map((step, index) => index === 0 && cell ? cell.mayBeAbsent : listType(definition, step.list)!.fields[step.field]!.optional === true)
			if (cell && steps.length === 1)
				return { range: cell.value, mayFail: false, mayBeAbsent: cell.mayBeAbsent, mayBePresent: cell.mayBePresent }
			// 經過的 ref 沒有值時求不出值。
			return { range: typeRange(type), mayFail: optional.slice(0, -1)
				.includes(true), mayBeAbsent: optional.at(-1)! }
		}
		if ('position' in node) {
			// 上限是 0 筆的清單讀不到任何一筆，值域照樣不能是空的。
			const limit = mostOf(readFrom({ of: node.position }, list))
			return { range: { kind: 'number', lower: { n: 1n, scale: 0 }, ...(limit === undefined ? {} : { upper: { n: BigInt(Math.max(1, limit)), scale: 0 } }) }, mayFail: false }
		}
		if ('record' in node)
			return notLowered()
		switch (node.op) {
			case 'checked': {
				const arg = analyzeNode(node.arg, list)
				const { mayBeAbsent, mayBePresent } = node.certain ? { mayBeAbsent: false, mayBePresent: true } : presence(arg)
				return {
					range: arg.range,
					mayFail: (node.evaluated ?? []).some(item => analyzeNode(item, list).mayFail) || (node.needs ?? []).some(item => operand(item, list).mayFail) || arg.mayFail || (node.required !== undefined && mayBeAbsent),
					mayBeAbsent: mayBeAbsent && node.required === undefined,
					mayBePresent: mayBePresent || (mode === 'raw' && node.required !== undefined),
				}
			}
			case 'add':
			case 'sub': {
				const { ranges: [a, b], mayFail } = numbers(node.args, list) as { ranges: [NumberRange, NumberRange], mayFail: boolean }
				const [low, high] = node.op === 'add' ? [b.lower, b.upper] : [b.upper, b.lower]
				const combine = node.op === 'add' ? add : subtract
				return {
					range: { kind: 'number', ...(a.lower && low ? { lower: combine(a.lower, low) } : {}), ...(a.upper && high ? { upper: combine(a.upper, high) } : {}) },
					mayFail,
				}
			}
			case 'mul': {
				const { ranges: [a, b], mayFail } = numbers(node.args, list) as { ranges: [NumberRange, NumberRange], mayFail: boolean }
				const finish = (value: Exact): Exact => node.scale === undefined ? value : rescale(value, node.scale, node.rounding!)
				return { range: corners(a, b, (x, y) => multiplyEnds(x, y, finish)), mayFail }
			}
			case 'div': {
				const { ranges: [a, b], mayFail } = numbers(node.args, list) as { ranges: [NumberRange, NumberRange], mayFail: boolean }
				// 除數可能是 0：求值可能失敗；除數接近 0 時商沒有界。
				if (sign(lowerEnd(b)) <= 0 && sign(upperEnd(b)) >= 0)
					return { range: { kind: 'number' }, mayFail: true }
				return { range: corners(a, b, (x, y) => divideEnds(x, y, (p, q) => divide(p, q, node.scale!, node.rounding!))), mayFail }
			}
			case 'round': {
				const { range, mayFail } = operand(node.arg, list) as Analyzed<NumberRange>
				return {
					range: { kind: 'number', ...(range.lower ? { lower: rescale(range.lower, node.scale, node.rounding) } : {}), ...(range.upper ? { upper: rescale(range.upper, node.scale, node.rounding) } : {}) },
					mayFail,
				}
			}
			case 'min':
			case 'max': {
				const { ranges, mayFail } = numbers(node.args, list)
				const pick = node.op === 'min' ? least : greatest
				return { range: between(pick(ranges.map(lowerEnd)), pick(ranges.map(upperEnd))), mayFail }
			}
			case 'if': {
				const condition = analyzePredicate(node.condition, list)
				// 條件一定成立或一定不成立時，另一支不會求值。
				const taken = [...(condition.range.mayBeFalse ? [] : [node.then]), ...(condition.range.mayBeTrue ? [] : [node.else])]
				const branches = (taken.length === 1 ? taken : [node.then, node.else]).map(branch => analyzeNode(branch, list))
				const range = branches.map(branch => branch.range)
					.reduce(join)
				return {
					// 走到的那一支一定沒有值時，值域用另一支的：用到它的地方要知道是哪一種值。
					range: range.kind === 'none'
						? [node.then, node.else].map(branch => analyzeNode(branch, list).range)
								.reduce(join)
						: range,
					mayFail: condition.mayFail || branches.some(branch => branch.mayFail),
					mayBeAbsent: branches.some(branch => presence(branch).mayBeAbsent),
					mayBePresent: branches.some(branch => presence(branch).mayBePresent),
				}
			}
			case 'coalesce': {
				const args: Analyzed<ValueRange>[] = []
				for (const arg of node.args) {
					args.push(analyzeNode(arg, list))
					// 一定有值時後面的不會求值。沒有值域的一定求不出值（`checked` 的 `required`）：編碼會拿後面的值來放，值域要一起算。
					if (!presence(args.at(-1)!).mayBeAbsent && args.at(-1)!.range.kind !== 'none')
						break
				}
				const range = args.map(arg => arg.range)
					.reduce(join)
				return {
					range: range.kind === 'none'
						? node.args.map(arg => analyzeNode(arg, list).range)
								.reduce(join)
						: range,
					mayFail: args.some(arg => arg.mayFail),
					mayBeAbsent: args.every(arg => presence(arg).mayBeAbsent),
					mayBePresent: args.some(arg => presence(arg).mayBePresent),
				}
			}
			case 'sum': {
				const of = operand(node.of, entering(listName(node.list), node, list)) as Analyzed<NumberRange>
				const where = node.where ? analyzePredicate(node.where, entering(listName(node.list), node, list)) : undefined
				const count = mostRead(node)
				// 每一筆貢獻的是它的值或 0（被 `where` 篩掉、或沒有這一筆）；沒有筆數上限時，會變動的那一邊沒有界。
				const side = (end: End, direction: -1 | 1): End => {
					if (sign(end) !== direction || count === 0)
						return ZERO
					if (count === undefined || typeof end === 'number')
						return direction
					return { n: end.n * BigInt(count), scale: end.scale }
				}
				return { range: between(side(lowerEnd(of.range), -1), side(upperEnd(of.range), 1)), mayFail: of.mayFail || (where?.mayFail ?? false) || sourceFails(listName(node.list)) }
			}
			case 'foldCase': {
				const { range, mayFail } = operand(node.arg, list) as Analyzed<TextRange>
				// 換過的文字長度可能不同，原本的樣式也不一定還符合。
				const values = range.values && [...new Set(range.values.map(value => foldText(value, node.letters)))].sort()
				// `ascii` 逐字換，長度不變。
				const longest = values ? Math.max(0, ...values.map(textLength)) : node.letters === 'ascii' ? range.maxLength : undefined
				return { range: { kind: 'text', ...(values ? { values } : {}), ...(longest === undefined ? {} : { maxLength: longest }) }, mayFail }
			}
			case 'union':
			case 'intersect':
			case 'difference': {
				const [a, b] = node.args.map(arg => operand(arg, list)) as [Analyzed<SetRange>, Analyzed<SetRange>]
				return { range: { kind: 'set', values: [...new Set([...a.range.values, ...b.range.values])] }, mayFail: a.mayFail || b.mayFail }
			}
			case 'count': {
				// 集合裡最多是可以放進去的每一個值。
				if ('arg' in node) {
					const { range, mayFail } = operand(node.arg, list) as Analyzed<SetRange>
					return { range: { kind: 'number', lower: ZERO, upper: { n: BigInt(range.values.length), scale: 0 } }, mayFail }
				}
				// list 的筆數最多是 `maxItems`，沒有上限時沒有界。
				const where = node.where ? analyzePredicate(node.where, entering(listName(node.list), node, list)) : undefined
				const count = mostRead(node)
				return { range: { kind: 'number', lower: ZERO, ...(count === undefined ? {} : { upper: { n: BigInt(count), scale: 0 } }) }, mayFail: (where?.mayFail ?? false) || sourceFails(listName(node.list)) }
			}
			case 'unionOver':
			case 'intersectOver': {
				// 聯集只會是每一筆的集合裡的值。交集在空的 list 時是型別上可以放的全部值，可能比每一筆的值域大（例如 `if` 的條件一定成立）。
				const { range, mayFail } = operand(node.of, entering(listName(node.list), node, list)) as Analyzed<SetRange>
				return { range: { kind: 'set', values: node.op === 'unionOver' ? range.values : universe(node.of, entering(listName(node.list), node, list)) }, mayFail: mayFail || sourceFails(listName(node.list)) }
			}
			case 'concat':
				// 只是清單公式的整個運算式，由 lists.ts 的 `listFormulaOf` 拆成一份一份。
				return notLowered()
			case 'collect': {
				const inner = entering(listName(node.list), node, list)
				const where = node.where ? analyzePredicate(node.where, inner) : undefined
				const of = analyzeNode(node.of!, inner)
				const type = listType(definition, listName(node.list))!
				const limit = mostRead(node)
				const tied = (limit === undefined || limit > 1) && !neverTies(type, node)
				return {
					range: of.range,
					// 清單一定是空的時候，什麼都不會求。
					mayFail: sourceFails(listName(node.list)) || (limit !== 0 && (tied || of.mayFail || (where?.mayFail ?? false) || (node.orderBy ?? []).some(({ by }) => operand(by, inner).mayFail))),
					// 一筆符合的都沒有時沒有值。
					mayBeAbsent: true,
					mayBePresent: limit !== 0 && (where?.range.mayBeTrue ?? true) && presence(of).mayBePresent,
				}
			}
		}
	}

	function analyzePredicate(predicate: ExpressionPredicate, list: Reach<string> | undefined): Analyzed<TruthRange> {
		if ('predicate' in predicate)
			return predicates.get(predicate.predicate)!
		switch (predicate.op) {
			case 'all':
			case 'any': {
				// 求值會短路：`all` 碰到一定不成立的、`any` 碰到一定成立的就停，後面的不會求值。
				const stops = (range: TruthRange): boolean => predicate.op === 'all' ? !range.mayBeTrue : !range.mayBeFalse
				const args: Analyzed<TruthRange>[] = []
				for (const arg of predicate.args) {
					args.push(analyzePredicate(arg, list))
					if (stops(args.at(-1)!.range))
						break
				}
				const every = (flag: 'mayBeTrue' | 'mayBeFalse'): boolean => args.every(arg => arg.range[flag])
				const some = (flag: 'mayBeTrue' | 'mayBeFalse'): boolean => args.some(arg => arg.range[flag])
				return {
					range: predicate.op === 'all'
						? { kind: 'boolean', mayBeTrue: every('mayBeTrue'), mayBeFalse: some('mayBeFalse') }
						: { kind: 'boolean', mayBeTrue: some('mayBeTrue'), mayBeFalse: every('mayBeFalse') },
					mayFail: args.some(arg => arg.mayFail),
				}
			}
			case 'not': {
				const { range, mayFail } = analyzePredicate(predicate.args[0], list)
				return { range: { kind: 'boolean', mayBeTrue: range.mayBeFalse, mayBeFalse: range.mayBeTrue }, mayFail }
			}
			case 'in': {
				const left = operand(predicate.args[0], list)
				const options = predicate.args[1].map(option => operand(option, list))
				const matches = options.map(option => compared('eq', left.range, option.range))
				return {
					range: { kind: 'boolean', mayBeTrue: matches.some(match => match.mayBeTrue), mayBeFalse: matches.every(match => match.mayBeFalse) },
					mayFail: left.mayFail || options.some(option => option.mayFail),
				}
			}
			case 'isPresent': {
				const analyzed = analyzeNode(predicate.args[0], list)
				const { mayBeAbsent, mayBePresent } = presence(analyzed)
				return { range: { kind: 'boolean', mayBeTrue: mayBePresent, mayBeFalse: mayBeAbsent }, mayFail: analyzed.mayFail }
			}
			case 'matches': {
				const { range, mayFail } = operand(predicate.args[0], list) as Analyzed<TextRange>
				return { range: matching(range, predicate.pattern), mayFail }
			}
			case 'contains':
			case 'subset':
			case 'isEmpty': {
				// 集合的值域只記可以放進去的值，看不出包不包含：真假都有可能。
				const args = predicate.args.map(arg => operand(arg, list))
				return { range: UNKNOWN, mayFail: args.some(arg => arg.mayFail) }
			}
			case 'forall':
			case 'exists': {
				// 空的 list 時 `forall` 成立、`exists` 不成立；有筆數時看每一筆的 `holds`。
				const { range, mayFail } = analyzePredicate(predicate.holds, entering(listName(predicate.list), predicate, list))
				const empty = mostRead(predicate) === 0
				return {
					range: predicate.op === 'forall'
						? { kind: 'boolean', mayBeTrue: true, mayBeFalse: !empty && range.mayBeFalse }
						: { kind: 'boolean', mayBeTrue: !empty && range.mayBeTrue, mayBeFalse: true },
					mayFail: (!empty && mayFail) || sourceFails(listName(predicate.list)),
				}
			}
			default: {
				const a = operand(predicate.args[0], list)
				const b = operand(predicate.args[1], list)
				return { range: compared(predicate.op, a.range, b.range), mayFail: a.mayFail || b.mayFail }
			}
		}
	}

	/** 清單公式的一份 `collect`：每個欄位照公式的規則算，加上這一份會不會求不出值。`within`、`allowed` 是留下來的每一筆的每個欄位都放得進去。 */
	function analyzePart(type: ListFormula['type'], part: ListPart): Pick<ListRange, 'cells' | 'most'> & Pick<FormulaRange, 'within' | 'allowed' | 'mayFail'> {
		const { node, needs, source, cells } = part
		const inner = entering(source, node, undefined)
		const where = node.where && analyzePredicate(node.where, inner)
		const limit = node.limit && operand(node.limit, undefined) as Analyzed<NumberRange>
		const top = limit?.range.upper && limit.range.upper.scale === 0 ? Number(limit.range.upper.n) : undefined
		const reads = mostRead({ list: source })
		const bounds = [reads, top].filter(bound => bound !== undefined)
		const most = bounds.length === 0 ? undefined : Math.max(0, Math.min(...bounds))
		const found = new Map<string, FormulaRange>()
		const settle = (field: string): FormulaRange => {
			const known = found.get(field)
			if (known)
				return known
			const result = settled(cellType(definition, type, field), analyzeNode(cells[field]!, inner), settle)
			found.set(field, result)
			return result
		}
		const all = Object.keys(type.fields)
			.map(field => [field, settle(field)] as const)
		const items = all.map(([, cell]) => cell)
		// 來源一定是空的時候，每一筆的都不會求；`limit` 是 0 時一筆都不留，`where` 和 `orderBy` 照樣求。
		const empty = reads === 0
		const none = most === 0
		// `limit` 至少是來源最多的筆數時不會切到。
		const least = limit?.range.lower
		const cuts = limit !== undefined && !(least && reads !== undefined && compare(least, exact(String(reads))) >= 0)
		const tied = (cuts || type.ordered === true) && !partNeverTies(definition, part)
		const itemFails = (where?.mayFail ?? false) || (node.orderBy ?? []).some(({ by }) => operand(by, inner).mayFail) || (!none && (items.some(cell => cell.mayFail) || tied))
		return {
			cells: Object.fromEntries(all),
			...(most === undefined ? {} : { most }),
			within: none || items.every(cell => cell.within),
			allowed: none || items.every(cell => cell.allowed),
			mayFail: sourceFails(source) || needs.some(need => operand(need, undefined).mayFail) || (limit !== undefined && (limit.mayFail || sign(lowerEnd(limit.range)) < 0)) || (!empty && itemFails),
		}
	}
	/** 清單公式：把每一份合起來，再看識別值會不會重複、筆數放不放得進去。 */
	function analyzeList(name: string, formula: ListFormula): void {
		const { type } = formula
		const parts = formula.parts.map(part => analyzePart(type, part))
		const most = parts.reduce<number | undefined>((sum, part) => sum === undefined || part.most === undefined ? undefined : sum + part.most, 0)
		const within = parts.every(part => part.within) && (keepsIdentity(definition, formula) || (most !== undefined && most <= 1)) && (type.maxItems === undefined || (most !== undefined && most <= type.maxItems))
		lists.set(name, {
			cells: Object.fromEntries(Object.keys(type.fields)
				.map(field => [field, parts.map(part => part.cells[field]!)
					.reduce(joinCells)])),
			...(most === undefined ? {} : { most }),
		})
		formulas.set(name, {
			body: { kind: 'none' },
			value: { kind: 'none' },
			within,
			allowed: parts.every(part => part.allowed),
			mayFail: !within || parts.some(part => part.mayFail),
			mayBeAbsent: false,
			mayBePresent: true,
		})
	}

	for (const key of compiled.order) {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		if (kind === 'predicate') {
			predicates.set(name, analyzePredicate(definition.predicates![name]!.predicate, undefined))
			continue
		}
		const list = listFormulaOf(definition, name)
		if (list) {
			analyzeList(name, list)
			continue
		}
		const formula = definition.formulas![name]!
		formulas.set(name, settled(formula.type as ExpressionScalarType, analyzeNode(formula.expression, undefined), other => formulas.get(other)!))
	}

	/** 一個運算式放進宣告的型別（公式，或清單公式的一個欄位）；`sibling` 是 `onlyIf` 看的那一個。 */
	function settled(type: ExpressionScalarType, analyzed: Analyzed<ValueRange>, sibling: (name: string) => FormulaRange): FormulaRange {
		const { mayBeAbsent, mayBePresent } = presence(analyzed)
		// 一定沒有值的公式：引用它的地方要知道是哪一種值，給宣告的範圍。`raw` 的 text 不給長度和樣式：線性編碼裡佔位的文字（linear.ts 的 `placeholder`）
		// 不一定符合，值域說一定符合時，用到它的輔助變數會放不進去。
		const declaredRange = mode === 'raw' && type.type === 'text' ? { kind: 'text' } as const : typeRange(type)
		const body = analyzed.range.kind === 'none' ? declaredRange : analyzed.range
		let within = true
		let value = body
		// text 的公式超過宣告的 `maxLength` 或不符合 `pattern` 時求值失敗：值域看得出一定放得進才算在範圍裡。
		if (body.kind === 'text' && type.type === 'text') {
			within = (type.maxLength === undefined || (body.maxLength !== undefined && body.maxLength <= type.maxLength))
				&& (type.pattern === undefined || !matching(body, type.pattern).mayBeFalse)
			if (mode === 'refined')
				value = narrowed(body, type)
		}
		if (body.kind === 'number' && isNumericType(type)) {
			const declared = typeRange(type) as NumberRange
			within = order(lowerEnd(declared), lowerEnd(body)) <= 0 && order(upperEnd(body), upperEnd(declared)) <= 0
			if (mode === 'refined') {
				const lower = greatest([lowerEnd(body), lowerEnd(declared)])
				const upper = least([upperEnd(body), upperEnd(declared)])
				// 交集是空的：這個公式永遠求不出值，引用它的地方也是；值域給宣告的範圍。
				value = order(lower, upper) > 0 ? declared : between(lower, upper)
			}
		}
		// 沒有值時沒有超不超出範圍的問題；不是 `optional` 的公式沒有值時求不出值。
		within ||= !mayBePresent
		const condition = onlyIfOf(type)
		const governor = condition && sibling(condition.key)
		const allowed = !condition || !mayBePresent || (!governor!.mayBeAbsent && (governor!.value as EnumRange).values.every(item => condition.values.includes(item)))
		return { body, value, within, allowed, mayFail: analyzed.mayFail || !within || !allowed || (mayBeAbsent && !type.optional), mayBeAbsent: mayBeAbsent && type.optional === true, mayBePresent: mayBePresent || (mode === 'raw' && !type.optional) }
	}
	return { formulas, lists, predicates, node: (node, list) => analyzeNode(node, list).range, analyzed: analyzeNode, truth: analyzePredicate }
}

const analyses = new WeakMap<CompiledExpression, { raw?: RangeAnalysis, refined?: RangeAnalysis }>()
/** 一份定義的區間分析，同一份只算一次。 */
export function rangesOf(compiled: CompiledExpression, mode: 'raw' | 'refined'): RangeAnalysis {
	const cached = analyses.get(compiled) ?? {}
	analyses.set(compiled, cached)
	return cached[mode] ??= analyzeRanges(compiled, mode)
}
