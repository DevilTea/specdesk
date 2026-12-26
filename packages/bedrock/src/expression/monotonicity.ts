// 結構上的單調性（W-03b3、D347 第 1 點 (b)、11 §6）：從公式的結構推出「這個輸入變大，結果不會變小（或不會變大）」。
// 推得出來的就是證明，不抽樣，也不會有反例；推不出來的不列，不代表不單調。
//
// 說法：公式 F 對一個輸入是 `nondecreasing`，是指任兩組合法輸入 A、B，B 只有那個輸入比 A 大（其餘相同），F 在兩組上都
// 求得出值時，F(A) <= F(B)。`nonincreasing` 反過來。「那個輸入」有三種：一個數值名詞；list 裡某一筆的一個數值欄位；
// list 多一筆（可以插在任何位置）。
//
// 做法是對運算式做抽象解釋，每個節點對每個輸入記「不減、不增、不知道」（沒記就是和它無關）：
// - 加、`min`、`max`、`round` 和捨入保持方向；減把右邊反過來。
// - 乘、除要看正負號，正負號從區間分析來（求值成功時的值域）；除數要整個在 0 的同一邊。
// - `if` 的條件和這個輸入有關就是不知道（條件會翻）；無關時兩次求值走同一支，取兩支的方向。
// - `sum` 的篩選條件和這個輸入有關就是不知道；無關時每一筆的方向就是加總的方向。多一筆時，加進來的那一項是 `of` 的值
//   或 0，所以看 `of` 的正負號。
// - `{ position }` 對「多一筆」是不知道：插在前面時後面每一筆的位置都多 1，插在後面時不變，加總的篩選和值會跟著變。
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { Reach } from './lists'
import type { NumberRange } from './ranges'
import type { ExpressionCollect, ExpressionDiagnostic, ExpressionListSource, ExpressionNode, ExpressionPredicate, ExpressionScalarType } from './types'
import { diagnostic, getCompiled } from './definition'
import { entering, followSteps, listFormulaOf, listType, readFrom, scalarFields } from './lists'
import { rangesOf } from './ranges'
import { listName, notLowered } from './records'
import { isNumericType } from './time'

/**
 * 公式 `formula` 對一個輸入的單調性。`noun` 是數值名詞時，是它的值變大；是 list 名詞時，有 `field` 是其中一筆的這個欄位
 * 變大，沒有 `field` 是多一筆。
 */
export interface ExpressionMonotonicity {
	formula: string
	noun: string
	field?: string
	direction: 'nondecreasing' | 'nonincreasing'
}

export type ExpressionMonotonicityResult
	= | { success: true, monotonic: readonly ExpressionMonotonicity[] }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

type Direction = 'up' | 'down' | 'unknown'
/** 每個輸入的方向；沒有列的輸入和這個運算式無關。key 是 `輸入的種類 名詞 欄位`。 */
type Trend = ReadonlyMap<string, Direction>
type Sign = 'nonnegative' | 'nonpositive' | 'mixed'
interface ListContext { readonly name: string, readonly fields: Readonly<Record<string, ExpressionScalarType>> }

const NONE: Trend = new Map()

/** 這些輸入的方向都不知道。 */
function unknown(inputs: Iterable<string>): Trend {
	return new Map([...inputs].map(input => [input, 'unknown']))
}

/** 數值的輸入：integer、decimal、money，以及當成秒數的 duration、instant（D465）。 */
function numeric(type: { readonly type: string }): boolean {
	return isNumericType(type as ExpressionScalarType)
}

function flip(direction: Direction): Direction {
	return direction === 'up' ? 'down' : direction === 'down' ? 'up' : 'unknown'
}

function flipped(trend: Trend): Trend {
	return new Map([...trend].map(([input, direction]) => [input, flip(direction)]))
}

/** 幾個相加的項合起來的方向：方向一致才保留。 */
function joined(parts: readonly Trend[]): Trend {
	const result = new Map<string, Direction>()
	for (const part of parts) {
		for (const [input, direction] of part)
			result.set(input, result.has(input) && result.get(input) !== direction ? 'unknown' : direction)
	}
	return result
}

function signOf(range: NumberRange): Sign {
	if (range.lower && range.lower.n >= 0n)
		return 'nonnegative'
	return range.upper && range.upper.n <= 0n ? 'nonpositive' : 'mixed'
}

/**
 * 兩個因數相乘的方向。只有一邊和這個輸入有關時，另一邊兩次求值的值相同，看它的正負號就好。兩邊都有關時，把負的因數
 * 看成「負號乘上非負的數」：兩個非負的數方向一致時乘積同方向，負號有奇數個時反過來。
 */
function product(a: Trend, signA: Sign, b: Trend, signB: Sign): Trend {
	const result = new Map<string, Direction>()
	const scaled = (direction: Direction, sign: Sign): Direction => sign === 'mixed' ? 'unknown' : sign === 'nonnegative' ? direction : flip(direction)
	for (const input of new Set([...a.keys(), ...b.keys()])) {
		const [left, right] = [a.get(input), b.get(input)]
		if (left === undefined || right === undefined) {
			result.set(input, left === undefined ? scaled(right!, signA) : scaled(left, signB))
			continue
		}
		const [x, y] = [scaled(left, signA), scaled(right, signB)]
		const together = x === y ? x : 'unknown'
		result.set(input, signA === signB ? together : flip(together))
	}
	return result
}

function analyze(compiled: CompiledExpression): ReadonlyMap<string, Trend> {
	const { definition } = compiled
	const ranges = rangesOf(compiled, 'refined')
	const formulas = new Map<string, Trend>()
	const predicates = new Map<string, ReadonlySet<string>>()
	/** 每個清單公式和哪些輸入有關。留下哪幾筆、每一筆的值都可能跟著變，方向不推。 */
	const lists = new Map<string, ReadonlySet<string>>()
	/** 一份清單多一筆：清單公式不是輸入，換成它用到的輸入。 */
	const itemsOf = (name: string): Iterable<string> => lists.get(name) ?? [`item ${name}`]

	/** 逐筆的運算裡面讀得到的每一筆。 */
	function inner(operator: { readonly list: ExpressionListSource, readonly as?: string }, outer: Reach<ListContext> | undefined): Reach<ListContext> {
		const name = listName(operator.list)
		return entering<ListContext>({ name, fields: scalarFields(definition, listType(definition, name)!) }, operator, outer)
	}
	/** 區間分析只要清單的名稱。 */
	function names({ item, as, outer }: Reach<ListContext>): Reach<string> {
		return entering(item.name, as === undefined ? {} : { as }, outer && names(outer))
	}

	function node(value: ExpressionNode, list: Reach<ListContext> | undefined): Trend {
		if ('literal' in value || 'absent' in value)
			return NONE
		if ('noun' in value)
			return numeric(definition.nouns[value.noun]!.type) ? new Map([[`noun ${value.noun}`, 'up']]) : NONE
		if ('formula' in value)
			return formulas.get(value.formula)!
		if ('field' in value) {
			// 沿 ref 讀到的值隨經過的每個欄位（和對方 list 的值）改變，方向推不出來（D467 (3)）。
			if (value.follow) {
				const { steps } = followSteps(definition, readFrom(value, list).name, value.field, value.follow) as { steps: readonly { list: string, field: string }[] }
				return unknown(steps.flatMap(step => [...lists.get(step.list) ?? [`field ${step.list} ${step.field}`]]))
			}
			const { name, fields } = readFrom(value, list)
			if (lists.has(name))
				return unknown(lists.get(name)!)
			return numeric(fields[value.field]!) ? new Map([[`field ${name} ${value.field}`, 'up']]) : NONE
		}
		if ('position' in value)
			return unknown(itemsOf(readFrom({ of: value.position }, list).name))
		const range = (operand: ExpressionNode): Sign => signOf(ranges.node(operand, list && names(list)) as NumberRange)
		if ('record' in value)
			return notLowered()
		switch (value.op) {
			// 前面的只決定求不求得出值。
			case 'checked':
				return node(value.arg, list)
			case 'add':
				return joined([node(value.args[0], list), node(value.args[1], list)])
			case 'sub':
				return joined([node(value.args[0], list), flipped(node(value.args[1], list))])
			case 'mul':
				return product(node(value.args[0], list), range(value.args[0]), node(value.args[1], list), range(value.args[1]))
			case 'div': {
				const [dividend, divisor] = [node(value.args[0], list), node(value.args[1], list)]
				const sign = range(value.args[1])
				// 除數可能在 0 的兩邊時，倒數不單調；被除數的方向也要看除數的正負號。
				if (sign === 'mixed')
					return new Map([...dividend.keys(), ...divisor.keys()].map(input => [input, 'unknown']))
				// 除以 b 是乘上 1/b：b 整個在 0 的同一邊時，1/b 和 b 同號、方向相反。
				return product(dividend, range(value.args[0]), flipped(divisor), sign)
			}
			case 'round':
				return node(value.arg, list)
			// `coalesce` 取第幾個看前面的有沒有值；有沒有值只由 `if` 的條件決定，條件讀的輸入那裡已經是不知道。
			case 'coalesce':
			case 'min':
			case 'max':
				return joined(value.args.map(arg => node(arg, list)))
			case 'if': {
				const result = new Map(joined([node(value.then, list), node(value.else, list)]))
				for (const input of predicate(value.condition, list))
					result.set(input, 'unknown')
				return result
			}
			case 'sum': {
				const of = node(value.of, inner(value, list))
				const filter = value.where ? predicate(value.where, inner(value, list)) : new Set<string>()
				const derived = lists.get(listName(value.list))
				if (derived)
					return new Map([...of, ...unknown([...derived, ...filter])])
				const item = `item ${listName(value.list)}`
				const result = new Map(of)
				// 多一筆：原本的每一筆照 `of` 對「多一筆」的方向變（引用的公式也加總這個 list 時才有關），再加上新的那一項。
				const added = signOf(ranges.node(value.of, names(inner(value, list))) as NumberRange)
				const fresh: Direction = added === 'nonnegative' ? 'up' : added === 'nonpositive' ? 'down' : 'unknown'
				result.set(item, of.has(item) && of.get(item) !== fresh ? 'unknown' : fresh)
				for (const input of filter)
					result.set(input, 'unknown')
				return result
			}
			case 'count':
				if ('arg' in value) {
					return unknown(node(value.arg, list)
						.keys())
				}
				// list 的筆數：多一筆時不會變少；`where` 用到的輸入方向不知道（它也讀同一份 list 時，多一筆可能讓原本的不算）。
				return new Map([...[...itemsOf(listName(value.list))].map(input => [input, lists.has(listName(value.list)) ? 'unknown' : 'up'] as const), ...unknown(value.where ? predicate(value.where, inner(value, list)) : [])])
			case 'foldCase':
				return unknown(node(value.arg, list)
					.keys())
			case 'unionOver':
			case 'intersectOver':
				return unknown([...node(value.of, inner(value, list))
					.keys(), ...itemsOf(listName(value.list))])
			case 'collect': {
				// 多一筆、或任何一筆的值改變都可能換成選另一筆。
				const item = inner(value, list)
				return unknown([...itemsOf(listName(value.list)), ...node(value.of!, item)
					.keys(), ...(value.where ? predicate(value.where, item) : []), ...(value.orderBy ?? []).flatMap(({ by }) => [...node(by, item)
					.keys()])])
			}
			case 'union':
			case 'intersect':
			case 'difference':
				// 集合不是數值的輸入；集合裡（例如 `if` 的條件）用到的數值輸入，方向不知道。
				return unknown(value.args.flatMap(arg => [...node(arg, list)
					.keys()]))
			case 'concat':
				// 只是清單公式的整個運算式，由 lists.ts 的 `listFormulaOf` 拆成一份一份。
				return notLowered()
		}
	}

	/** Predicate 和哪些輸入有關。 */
	function predicate(value: ExpressionPredicate, list: Reach<ListContext> | undefined): ReadonlySet<string> {
		if ('predicate' in value)
			return predicates.get(value.predicate)!
		switch (value.op) {
			case 'all':
			case 'any':
			case 'not':
				return new Set(value.args.flatMap(arg => [...predicate(arg, list)]))
			case 'in':
				return new Set([value.args[0], ...value.args[1]].flatMap(arg => [...node(arg, list)
					.keys()]))
			case 'forall':
			case 'exists':
				// 多一筆或每一筆的值都可能改變真假。
				return new Set([...predicate(value.holds, inner(value, list)), ...itemsOf(listName(value.list))])
			default:
				return new Set(value.args.flatMap(arg => [...node(arg, list)
					.keys()]))
		}
	}

	for (const key of compiled.order) {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		const derived = kind === 'formula' ? listFormulaOf(definition, name) : undefined
		if (derived) {
			lists.set(name, new Set(derived.parts.flatMap(({ source, node: collect, cells }) => {
				const { where, orderBy = [], limit } = collect
				const item = inner(collect as ExpressionCollect, undefined)
				const values = [...orderBy.map(({ by }) => by), ...Object.values(cells)].map(value => node(value as ExpressionNode, item))
				return [...itemsOf(source), ...values.flatMap(value => [...value.keys()]), ...(where ? predicate(where as ExpressionPredicate, item) : []), ...(limit
					? node(limit as ExpressionNode, undefined)
							.keys()
					: [])]
			})))
		}
		else if (kind === 'formula') {
			formulas.set(name, node(definition.formulas![name]!.expression as ExpressionNode, undefined))
		}
		else {
			predicates.set(name, predicate(definition.predicates![name]!.predicate as ExpressionPredicate, undefined))
		}
	}
	return formulas
}

/**
 * 每個數值公式從結構推得出來的單調性，照公式在定義裡的順序、名詞的名稱、欄位的名稱排（list 的「多一筆」排在欄位前面）。
 * 沒有列的組合是推不出來，或公式和那個輸入無關。
 */
export function analyzeExpressionMonotonicity(handle: ValidatedExpressionDefinition): ExpressionMonotonicityResult {
	const compiled = getCompiled(handle)
	if (!compiled)
		return { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Monotonicity analysis requires a validated definition')] }
	const trends = analyze(compiled)
	const monotonic: ExpressionMonotonicity[] = []
	for (const [formula, { type }] of Object.entries(compiled.definition.formulas ?? {})) {
		if (!numeric(type))
			continue
		const entries = [...trends.get(formula)!]
			.filter(([, direction]) => direction !== 'unknown')
			.map(([input, direction]): ExpressionMonotonicity => {
				const [, noun, field] = input.split(' ') as [string, string, string | undefined]
				return { formula, noun, ...(field === undefined ? {} : { field }), direction: direction === 'up' ? 'nondecreasing' : 'nonincreasing' }
			})
		const order = (entry: ExpressionMonotonicity): string => `${entry.noun} ${entry.field ?? ''}`
		monotonic.push(...entries.sort((a, b) => order(a) < order(b) ? -1 : 1))
	}
	return { success: true, monotonic }
}
