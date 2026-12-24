// 文字的樣式、不分大小寫和先後在證明層的寫法（D497；linear.ts 的 text 是不透明的值）。每個 text 變數有一個和字面值都不同的「其他的值」
// （標記）。對字面值，樣式、長度、先後和 `foldCase` 的結果都算得出來；對標記，它們是不受限制的未知數，只保證同一個標記、同一個樣式的
// 結果相同（樣式之間的關係不推）。所以證得出來的一定成立；找到的反例要能換回實際的文字，由求值器確認。
//
// - 樣式：每個標記和每個樣式一個 0/1 變數。型別有 `pattern` 的變數是某個標記時，那個標記符合這個樣式。
// - 長度：公式的值可能超過它宣告的 `maxLength` 時，每個標記一個長度的變數。這種公式要用這裡的寫法，即使定義沒有用到其他文字的運算：
//   把標記一律當成放得進，會把「不會超過」證成成立。
// - `foldCase`：字面值的結果也放進可能的值；每個標記的結果是一個變數，可能是任何一個值，或只屬於它的新標記。
// - 先後：字面值照碼位排，相鄰兩個之間留下放得下全部標記的空位；每個標記一個名次，和字面值的名次都不同。
import type { IntegerVariable, Linear, LinearFormula } from '../core/linear-integer'
import type { SourcePath } from '../core/types'
import type { CompiledExpression } from './definition'
import type { RangeAnalysis } from './ranges'
import type { ExpressionFoldLetters, ExpressionListType, ExpressionScalarType } from './types'
import { allOf, anyOf, constantLinear, disjunction, equalTo, FALSE, isTrue, lessOrEqual, lessThan, negate, TRUE, variableLinear } from '../core/linear-integer'
import { cellType } from './lists'
import { limitedMatcher, patternTexts } from './pattern'
import { caseVariants, compareText, foldText, textLength } from './text'

type TextType = Extract<ExpressionScalarType, { type: 'text' }>
/** 一個 text 的值：每個可能的值成立的條件；`variable` 是值直接是一個變數時的編號和它的值的清單。 */
export interface TextSymbol {
	readonly cases: readonly { readonly when: LinearFormula, readonly value: string }[]
	readonly variable?: { readonly index: number, readonly values: readonly string[] }
}

/** 一段文字放不放得進型別的 `maxLength` 和 `pattern`；`matches` 不知道時也不知道。 */
export function fitsText<T extends boolean | undefined>(type: TextType, value: string, matches: (pattern: string, value: string) => T): T | boolean {
	return (type.maxLength === undefined || textLength(value) <= type.maxLength) && (type.pattern === undefined || matches(type.pattern, value))
}

export interface TextUse {
	/** 用到的樣式：型別的 `pattern` 和 `matches`。 */
	readonly patterns: readonly string[]
	readonly letters: readonly ExpressionFoldLetters[]
	readonly ordered: boolean
	/** 公式宣告的 `maxLength`，只列區間分析看不出不會超過的。 */
	readonly lengths: readonly number[]
}

/**
 * 定義用到哪些文字的運算；都沒有用到時是 undefined，text 照原本的寫法（只有相等）。`raw` 是 `raw` 模式的區間分析；`checked` 給了的話只看
 * 這些公式的 `maxLength`。
 */
export function textUseOf(compiled: CompiledExpression, raw: RangeAnalysis, checked?: ReadonlySet<string>): TextUse | undefined {
	const patterns = new Set<string>()
	const letters = new Set<ExpressionFoldLetters>()
	const visit = (value: unknown): void => {
		if (typeof value !== 'object' || value === null)
			return
		const node = value as Record<string, unknown>
		if ((node.type === 'text' || node.op === 'matches') && typeof node.pattern === 'string')
			patterns.add(node.pattern)
		if (node.op === 'foldCase')
			letters.add(node.letters as ExpressionFoldLetters)
		Object.values(node)
			.forEach(visit)
	}
	visit(compiled.definition)
	const ordered = compiled.sortsText || compiled.comparisons.some(site => site.operand === 'text' && site.operator !== 'eq' && site.operator !== 'neq')
	const lengths = new Set<number>()
	for (const [name, { type }] of Object.entries(compiled.definition.formulas ?? {})) {
		if (type.type === 'text' && type.maxLength !== undefined && !raw.formulas.get(name)!.within && (!checked || checked.has(name)))
			lengths.add(type.maxLength)
		// 清單公式的每個欄位和一個公式相同。
		for (const [field, cell] of Object.entries(raw.lists.get(name)?.cells ?? {})) {
			const declared = cellType(compiled.definition, type as ExpressionListType, field)
			if (declared.type === 'text' && declared.maxLength !== undefined && !cell.within && (!checked || checked.has(name)))
				lengths.add(declared.maxLength)
		}
	}
	if (patterns.size + letters.size + lengths.size === 0 && !ordered)
		return undefined
	return { patterns: [...patterns].sort(), letters: [...letters].sort(), ordered, lengths: [...lengths].sort((a, b) => a - b) }
}

/** 產生的文字最長幾個字元。 */
const MAX_LONG_TEXT = 1_000

/**
 * 長度剛好在上限和多一個字元的文字（抽樣和換回實際的文字用）；上限太大時不產生，那麼長的文字沒有人看得懂。`letters` 有 `unicode` 時加上本來
 * 放得進、換過之後才超過的：剛好在上限、換過多一個字元的（`ß` 換成 `ss`），和換過會超過的最短的（`ΐ` 換成三個字元，沒有字元會變得更長）。
 */
export function longTexts(lengths: readonly number[], chars: readonly string[], letters: readonly ExpressionFoldLetters[]): readonly string[] {
	return lengths.filter(length => length <= MAX_LONG_TEXT)
		.flatMap(length => [
			...chars.flatMap(char => [char.repeat(length), char.repeat(length + 1)]),
			...(letters.includes('unicode') ? [`${chars[0]!.repeat(Math.max(0, length - 1))}ß`, 'ΐ'.repeat(Math.floor(length / 3) + 1)] : []),
		])
}
/**
 * 最多幾個 text 變數（list 的每一筆各算一個）：寫法的大小和它的平方成正比，而這麼多筆的主張本來就遠遠超過證明的預算，超過時直接回報
 * 預算不夠，交給抽樣。
 */
export const MAX_TEXT_MARKERS = 100
/** 標記互相不同的限制是兩兩一組；標記超過這個數時不寫（只會證不出來，不會證錯）。 */
const MAX_DISTINCT_RANKS = 8
/** 換回實際的文字最多試幾次，總共最多看幾個候選；用完時每個標記取目前最合的一個。 */
const ATTEMPTS = 8
const MAX_TRIED = 20_000
/** 把一組解換回實際的文字時最多比對幾步；用完之後沒比過的當成不合，只會確認不了，不會回報錯的反例。 */
const TEXT_SEARCH_STEPS = 2_000_000
/** `foldCase` 的性質（結果再換一次不變）對每個標記逐個值寫；標記超過這個數時不寫（只會證不出來，不會證錯）。 */
const MAX_RELATED_FOLDS = 4

export function textModel(options: {
	readonly use: TextUse
	readonly literals: readonly string[]
	/** 每個 text 變數的「其他的值」。 */
	readonly markers: readonly string[]
	readonly newMarker: () => string
	/** 一段文字符不符合樣式；步數用完時由呼叫端丟例外，整個證明沒有完成。 */
	readonly matches: (pattern: string, value: string) => boolean
	readonly fresh: (bounds: IntegerVariable, path: SourcePath) => number
	readonly constraints: LinearFormula[]
}) {
	const { use, markers, fresh, constraints, matches } = options
	const literals = [...new Set([...options.literals, ...use.letters.flatMap(letters => options.literals.map(value => foldText(value, letters)))])].sort(compareText)
	const known = new Set(literals)
	/** `foldCase` 的結果是全新的文字時的標記：每個「其他的值」、每種 `letters` 各一個。 */
	const folded = new Map<string, { readonly owner: string, readonly letters: ExpressionFoldLetters }>()
	const foldMarkers = new Map<string, string>()
	for (const letters of use.letters) {
		for (const owner of markers) {
			const marker = options.newMarker()
			folded.set(marker, { owner, letters })
			foldMarkers.set(`${letters} ${owner}`, marker)
		}
	}
	const all = [...literals, ...markers, ...folded.keys()]
	const position = new Map(all.map((value, index) => [value, index]))
	const typed: { readonly type: TextType, readonly variable: number, readonly values: readonly string[], readonly single: boolean }[] = []

	/** 記在第一次用到的地方，同一個 key 只建一次。 */
	function once<T>(cache: Map<string, T>, key: string, create: () => T): T {
		if (!cache.has(key))
			cache.set(key, create())
		return cache.get(key)!
	}
	const bits = new Map<string, number>()
	const lengths = new Map<string, number>()
	const folds = new Map<string, number>()
	const ranks = new Map<string, number>()
	const foldResults = new Map<string, TextSymbol>()
	const rankResults = new Map<string, Linear>()

	function valuesOf(type: TextType): readonly string[] {
		return [...literals.filter(value => fitsText(type, value, matches)), ...markers]
	}

	function symbolFor(variable: number, values: readonly string[]): TextSymbol {
		const linear = variableLinear(variable)
		return { cases: values.map((value, index) => ({ when: equalTo(linear, constantLinear(BigInt(index))), value })), variable: { index: variable, values } }
	}

	/** 這個值符合樣式的條件。 */
	function matching(value: string, pattern: string, path: SourcePath): LinearFormula {
		if (known.has(value))
			return matches(pattern, value) ? TRUE : FALSE
		return lessOrEqual(constantLinear(1n), variableLinear(once(bits, `${value} ${pattern}`, () => fresh({ min: 0n, max: 1n }, path))))
	}

	const limits = new Set<number>()
	function within(value: string, maxLength: number, path: SourcePath): LinearFormula {
		limits.add(maxLength)
		if (known.has(value))
			return textLength(value) <= maxLength ? TRUE : FALSE
		return lessOrEqual(variableLinear(once(lengths, value, () => fresh({ min: 0n }, path))), constantLinear(BigInt(maxLength)))
	}

	/** 這個值 `foldCase` 的結果在 `all` 裡的位置。 */
	function foldedPosition(value: string, letters: ExpressionFoldLetters, path: SourcePath): Linear {
		if (known.has(value))
			return constantLinear(BigInt(position.get(foldText(value, letters))!))
		const result = folded.get(value)
		// 換過的再換一次不變；`unicode` 換過的沒有 A–Z。`ascii` 換過的再用 `unicode` 換，等於直接用 `unicode` 換。
		if (result && (result.letters === letters || result.letters === 'unicode'))
			return constantLinear(BigInt(position.get(value)!))
		const owner = result?.owner ?? value
		return variableLinear(once(folds, `${letters} ${owner}`, () => fresh({ min: 0n, max: BigInt(all.length - 1) }, path)))
	}

	const width = BigInt(all.length + 1)
	/** 這個值的名次：字面值是固定的，標記是和字面值都不同的變數。 */
	function rankOf(value: string, path: SourcePath): Linear {
		if (known.has(value))
			return constantLinear(BigInt(literals.indexOf(value) + 1) * width)
		return variableLinear(once(ranks, value, () => {
			const rank = fresh({ min: 0n, max: BigInt(literals.length + 1) * width }, path)
			literals.forEach(literal => constraints.push(negate(equalTo(variableLinear(rank), rankOf(literal, path)))))
			return rank
		}))
	}

	function key(symbol: TextSymbol, tail: string): string | undefined {
		return symbol.variable && `${symbol.variable.index} ${tail}`
	}

	/**
	 * `foldCase` 的性質：結果再換一次不變；`unicode` 換過的再用 `ascii` 換也不變；先用 `ascii` 換過再用 `unicode` 換，等於直接用 `unicode` 換；`ascii` 換過的不會排到前面（A–Z 在 a–z 前面）。走訪時新建的結果也會走到。
	 */
	function relateFolds(): void {
		for (const [name, variable] of folds) {
			const [letters, owner] = [name.slice(0, name.indexOf(' ')) as ExpressionFoldLetters, name.slice(name.indexOf(' ') + 1)]
			constraints.push(disjunction(all.map((result, index) => {
				const at = constantLinear(BigInt(index))
				const both = use.letters.length === 2
				return allOf(
					equalTo(variableLinear(variable), at),
					equalTo(foldedPosition(result, letters, []), at),
					both && letters === 'unicode' ? equalTo(foldedPosition(result, 'ascii', []), at) : TRUE,
					both && letters === 'ascii' ? equalTo(foldedPosition(result, 'unicode', []), foldedPosition(owner, 'unicode', [])) : TRUE,
					letters === 'ascii' && ranks.has(owner) ? lessOrEqual(rankOf(owner, []), rankOf(result, [])) : TRUE,
				)
			})))
		}
	}

	return {
		valuesOf,
		/** 是不是字面值（包括字面值 `foldCase` 的結果）；其他的文字用標記代表。 */
		literal: (value: string): boolean => known.has(value),
		symbolFor,
		/** 登記一個 text 型別的變數：它是某個標記時，那個標記符合型別的 `pattern`、不超過 `maxLength`（{@link finish} 寫成限制）。 */
		declare: (type: TextType, variable: number, single: boolean): void => {
			typed.push({ type, variable, values: valuesOf(type), single })
		},
		matches: (symbol: TextSymbol, pattern: string, path: SourcePath): LinearFormula => disjunction(symbol.cases.map(({ when, value }) => allOf(when, matching(value, pattern, path)))),
		/** 公式的值放得進宣告的型別的條件。 */
		inRange: (symbol: TextSymbol, type: TextType, path: SourcePath): LinearFormula => disjunction(symbol.cases.map(({ when, value }) => allOf(
			when,
			type.maxLength === undefined ? TRUE : within(value, type.maxLength, path),
			type.pattern === undefined ? TRUE : matching(value, type.pattern, path),
		))),
		foldCase: (symbol: TextSymbol, letters: ExpressionFoldLetters, path: SourcePath): TextSymbol => {
			if (symbol.cases.every(({ value }) => known.has(value))) {
				// 每一種情況都是字面值：直接換，同一個結果的條件合在一起。
				const cases = new Map<string, LinearFormula[]>()
				for (const { when, value } of symbol.cases)
					cases.set(foldText(value, letters), [...(cases.get(foldText(value, letters)) ?? []), when])
				return { cases: [...cases].map(([value, options]) => ({ when: disjunction(options), value })) }
			}
			const create = (): TextSymbol => {
				const result = fresh({ min: 0n, max: BigInt(all.length - 1) }, path)
				constraints.push(disjunction(symbol.cases.map(({ when, value }) => allOf(when, equalTo(variableLinear(result), foldedPosition(value, letters, path))))))
				return symbolFor(result, all)
			}
			const cached = key(symbol, letters)
			return cached === undefined ? create() : once(foldResults, cached, create)
		},
		/** 比先後用的名次。 */
		rank: (symbol: TextSymbol, path: SourcePath): Linear => {
			const [only] = symbol.cases
			if (symbol.cases.length === 1 && known.has(only!.value))
				return rankOf(only!.value, path)
			const create = (): Linear => {
				const result = variableLinear(fresh({ min: 0n, max: BigInt(literals.length + 1) * width }, path))
				constraints.push(disjunction(symbol.cases.map(({ when, value }) => allOf(when, equalTo(result, rankOf(value, path))))))
				return result
			}
			const cached = key(symbol, 'rank')
			return cached === undefined ? create() : once(rankResults, cached, create)
		},
		/** 全部翻完之後補上的限制：型別對標記的要求，和標記的名次互相不同。 */
		finish: (): void => {
			// 每個變數一個析取：是某個值，而且那個值符合型別。每一種情況都把變數定下來，比逐個標記寫「不是它，或它符合」好解。
			// 只有長度的限制時，比每個公式的上限都寬的型別不影響結論，不寫。
			const longest = Math.max(0, ...limits)
			for (const { type, variable, values, single } of typed) {
				// list 的筆數很多時（這時只有長度的限制），只寫純量名詞的：每一筆都寫，大小和筆數的平方成正比。
				if (markers.length > MAX_TEXT_MARKERS && !single)
					continue
				const required = (value: string): LinearFormula => {
					const bit = type.pattern === undefined ? undefined : bits.get(`${value} ${type.pattern}`)
					const length = type.maxLength === undefined || type.maxLength > longest ? undefined : lengths.get(value)
					return allOf(
						bit === undefined ? TRUE : lessOrEqual(constantLinear(1n), variableLinear(bit)),
						length === undefined ? TRUE : lessOrEqual(variableLinear(length), constantLinear(BigInt(type.maxLength!))),
					)
				}
				if (values.some(value => !isTrue(required(value))))
					constraints.push(disjunction(values.map((value, index) => allOf(equalTo(variableLinear(variable), constantLinear(BigInt(index))), required(value)))))
			}
			if (markers.length <= MAX_RELATED_FOLDS)
				relateFolds()
			const ranked = [...ranks.values()]
			if (ranked.length <= MAX_DISTINCT_RANKS) {
				ranked.forEach((rank, index) => ranked.slice(0, index)
					.forEach(other => constraints.push(anyOf(lessThan(variableLinear(rank), variableLinear(other)), lessThan(variableLinear(other), variableLinear(rank))))))
			}
		},
		/**
		 * 把一組解裡的標記換回實際的文字：依序替每個標記從候選的文字裡挑出和這組解最合的一個（樣式、長度、先後、`foldCase` 的結果）；前面挑的
		 * 讓後面湊不出來時，從別的候選開始再試幾次。不一定每一項都湊得出來；湊不出來時主張由求值器確認不了，回報沒有確認。
		 */
		texts: (model: readonly bigint[]): ReadonlyMap<string, string> => {
			const search = limitedMatcher(TEXT_SEARCH_STEPS)
			const pool = candidates(use, literals, [...limits], 2 * markers.length)
			const used = typed.map(({ type, variable, values }) => ({ type, value: values[Number(model[variable]!)]! }))
			const wanted = [...new Set(used.map(entry => entry.value))].filter(value => !known.has(value))
				.sort((a, b) => position.get(a)! - position.get(b)!)
			const violations = (marker: string, text: string, chosen: ReadonlyMap<string, string>): number => {
				const checks: boolean[] = [
					...used.filter(entry => entry.value === marker)
						.map(({ type }) => fitsText(type, text, search) === true),
					...use.patterns.map((pattern) => {
						const bit = bits.get(`${marker} ${pattern}`)
						return bit === undefined || (model[bit] === 1n) === search(pattern, text)
					}),
				]
				const length = lengths.get(marker)
				if (length !== undefined)
					checks.push([...limits].every(limit => (textLength(text) <= limit) === (model[length]! <= BigInt(limit))))
				const rank = ranks.get(marker)
				if (rank !== undefined) {
					for (const [other, order] of [...literals.map(value => [value, rankOf(value, []).constant] as const), ...[...chosen].flatMap(([item, value]) => ranks.has(item) ? [[value, model[ranks.get(item)!]!] as const] : [])])
						checks.push((compareText(text, other) < 0) === (model[rank]! < order))
				}
				return checks.filter(check => !check).length
			}
			const foldTargets = (marker: string): (readonly [ExpressionFoldLetters, string])[] => use.letters.flatMap((letters) => {
				const variable = folds.get(`${letters} ${marker}`)
				return variable === undefined ? [] : [[letters, all[Number(model[variable]!)]!] as const]
			})
			let tried = 0
			/** 從候選的第 `start` 個開始，每個標記挑最合的一個；`missed` 是合不上的項數。 */
			const attempt = (start: number): { readonly chosen: ReadonlyMap<string, string>, readonly missed: number } => {
				const chosen = new Map<string, string>()
				let missed = 0
				for (const marker of wanted) {
					const taken = new Set([...literals, ...chosen.values()])
					const fixed = chosen.get(marker)
					const options = fixed === undefined ? [...pool.slice(start), ...pool.slice(0, start), ...[...taken].flatMap(caseVariants)].filter(text => !taken.has(text)) : [fixed]
					let best: { readonly text: string, readonly count: number } | undefined
					for (const text of options) {
						let count = violations(marker, text, chosen)
						for (const [letters, target] of foldTargets(marker)) {
							const result = foldText(text, letters)
							const expected = known.has(target) ? target : target === marker ? text : chosen.get(target)
							// 結果是還沒有文字的標記時，要是全新的文字，而且合得上那個標記的樣式。
							count += expected === undefined ? (taken.has(result) || result === text ? 1 : violations(target, result, chosen)) : result === expected ? 0 : 1
						}
						if (!best || count < best.count)
							best = { text, count }
						if (count === 0 || ++tried >= MAX_TRIED)
							break
					}
					missed += best!.count
					chosen.set(marker, best!.text)
					for (const [letters, target] of foldTargets(marker)) {
						if (!known.has(target) && !chosen.has(target))
							chosen.set(target, foldText(best!.text, letters))
					}
				}
				return { chosen, missed }
			}
			let result = attempt(0)
			for (let round = 1; round < ATTEMPTS && result.missed > 0; round++) {
				if (tried >= MAX_TRIED)
					break
				const next = attempt(round * 7 % pool.length)
				if (next.missed < result.missed)
					result = next
			}
			return result.chosen
		},
	}
}

/** 換回實際的文字時依序試的候選：短的編號、樣式產生的文字、只差大小寫的、緊接在每個字面值後面的，和長度剛好在上限兩側的。 */
function candidates(use: TextUse, literals: readonly string[], limits: readonly number[], count: number): readonly string[] {
	const numbers = Array.from({ length: count + literals.length + 10 }, (_, index) => index.toString(36))
	const words = Array.from({ length: count + 5 }, (_, index) => `${'bmaz'[index % 4]}${index.toString(36)}c`)
	const cased = use.letters.length > 0 ? [...words, ...literals].flatMap(caseVariants) : []
	const patterned = use.patterns.flatMap(pattern => Object.values(patternTexts(pattern))
		.flat()) as string[]
	const ordered = use.ordered ? ['', ' ', '~', ...literals.flatMap(value => [`${value} `, `${value}0`, `${value}~`])] : []
	const long = longTexts(limits, ['a', 'A', '0'], use.letters)
	return [...new Set([...cased, ...numbers, ...patterned, ...(use.letters.length > 0 ? patterned.flatMap(caseVariants) : []), ...ordered, ...long])]
}
