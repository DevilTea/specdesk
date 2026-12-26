// 運算式的 mutant（W-03b3、D345 第 4 點、D360）：一次只改一處，數值字面值往下或往上一個格點、比較子 `gte`↔`gt`、
// `lte`↔`lt` 互換，量詞 `forall`↔`exists` 互換（D487 (2)），樣式的重複次數少一次或多一次，拿掉不分大小寫（D497），`collect` 少一層排序、排序反向和拿掉 `where`；對一組測試向量判斷每個 mutant 有沒有被抓到。至少有一個向量在原本的定義上一致、在 mutant 上不一致
// 就算抓到。
//
// 沒抓到的 mutant 再分三種。「等價」的意思是：每一組合法輸入，原本的公式（或 Predicate）求得出值時，改過的也求得出同一個
// 值；這種 mutant 沒有任何向量抓得到，不算存活。判斷的順序：
// 1. 區間分析：被改的位置求值時走不到，或它外面有一層的值在兩邊都確定而且相同。
// 2. 抽樣：找到一組分得出兩邊的輸入就是存活，縮小之後當成見證。
// 3. 證明層：把改過的公式放進同一份定義，問「兩邊的值永遠相同」和「原本求得出值時改過的也求得出」。證得出來是等價，
//    找到的輸入用求值器確認之後是存活，證不出來是不知道。
import type { SourcePath } from '../core/types'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { Reach } from './lists'
import type { StepBudget } from './pattern'
import type { ExpressionProofIncompleteReason, ExpressionProofLimits, ExpressionProofMethod, Goal } from './proof'
import type { Analyzed, RangeAnalysis, ValueRange } from './ranges'
import type { FieldType, RecordType } from './records'
import type { ExpressionSamplingOptions } from './sampling'
import type { ExpressionCollect, ExpressionComparisonOperator, ExpressionDefinition, ExpressionDiagnostic, ExpressionFoldLetters, ExpressionFormula, ExpressionInputs, ExpressionItemResult, ExpressionLiteral, ExpressionNode, ExpressionOptional, ExpressionOutputValue, ExpressionPredicate, ExpressionPredicateDefinition } from './types'
import { canonicalDecimal, compareDecimal } from '../core/lattice'
import { compare, exact, format } from './arithmetic'
import { compileWithRecords, defineExpression, diagnostic, getCompiled } from './definition'
import { entering, fieldScalar, isOrdered, readFrom } from './lists'
import { patternVariants, samePattern, spend } from './pattern'
import { claimNouns, completed, readProofLimits, solveGoal } from './proof'
import { rangesOf } from './ranges'
import { closeIssue, coreOf, originOf, wholeOf } from './record-map'
import { evaluateExpression } from './recorded'
import { elementType, holdsList, holdsOpenSetType, isListType, isOpenSet, isRecordType, mayLack, notLowered } from './records'
import { inputStream, shrinkInputs } from './sampling'
import { NUMBER } from './shape'
import { numericLiteral, secondsOf, shownNumber, timeOf } from './time'

/** 預設最多產生幾個 mutant（數值是暫定的）。 */
export const DEFAULT_EXPRESSION_MUTANT_LIMIT = 200

/** 會被移動一個格點的字面值：integer、decimal、money，以及 duration、instant（格點是秒的小數位數，改過的值寫成正規的 ISO 8601）。 */
type NumericLiteral = Extract<ExpressionLiteral, { type: 'integer' | 'decimal' | 'money' | 'duration' | 'instant' }>
type Toggled = 'gt' | 'gte' | 'lt' | 'lte'
type Quantifier = 'forall' | 'exists'
type Direction = 'asc' | 'desc'

/**
 * 改了什麼：字面值往下、往上一個格點（`before`、`after` 是字面值）；比較子互換（`before`、`after` 是比較子）；量詞互換（`before`、`after` 是 `forall`、`exists`）；`matches` 的樣式改一處重複的
 * 次數（`before`、`after` 是整個樣式）；拿掉 `foldCase`，改成分大小寫（`before` 是它的 `letters`，`after` 是 `none`）；`collect` 少一層排序（`orderKey`，`before` 是那一層的方向，`after` 是 `none`）、
 * 一層排序反向（`direction`，`before`、`after` 是方向）、拿掉 `where`（`before` 是 `where`，`after` 是 `none`）；拿掉的內容在原本的定義裡 `path` 的位置。
 */
export type ExpressionMutantChange
	= | { change: 'decrease' | 'increase', before: ExpressionLiteral, after: ExpressionLiteral }
		| { change: 'toggle', before: ExpressionComparisonOperator, after: ExpressionComparisonOperator }
		| { change: 'quantifier', before: Quantifier, after: Quantifier }
		| { change: 'pattern', before: string, after: string }
		| { change: 'caseSensitive', before: ExpressionFoldLetters, after: 'none' }
		| { change: 'orderKey', before: Direction, after: 'none' }
		| { change: 'direction', before: Direction, after: Direction }
		| { change: 'where', before: 'where', after: 'none' }

/** 一個 mutant：`path` 是被改的字面值、比較、那一層排序（`orderBy` 的第幾個）或 `where` 的位置，`definition` 是改過的定義。 */
export type ExpressionMutant = ExpressionMutantChange & { path: SourcePath, definition: ExpressionDefinition }

/**
 * `limit` 是最多產生幾個，預設 200。`within` 給了的話只改列出的公式和 Predicate 裡的位置（沒列的那一種一個都不改），`limit`
 * 只算它們的；沒給是全部。
 */
export interface ExpressionMutantOptions {
	limit?: number
	within?: { formulas?: readonly string[], predicates?: readonly string[] }
}

/** 哪些公式和 Predicate 可以改（`within`）；undefined 是全部。 */
type Within = Readonly<Record<Site['kind'], ReadonlySet<string>>> | undefined

export type ExpressionMutants
	= | { success: true, mutants: readonly ExpressionMutant[], truncated: boolean }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/** 公式的預期值；`record` 是物件，沒有值的欄位省略，清單（清單公式的結果，或 `record` 裡面的）是物件陣列（和輸入的寫法相同）。 */
export type ExpressionExpectedValue = string | boolean | readonly string[] | ExpressionExpectedRecord | readonly ExpressionExpectedRecord[]
export interface ExpressionExpectedRecord { readonly [field: string]: ExpressionExpectedValue }

/**
 * 測試向量：一組輸入和預期的結果，可以只寫一部分的公式和 Predicate。公式的預期值是十進位字串（數值，依數學上的值比較）、
 * enum 的值或 boolean，裡面的清單照它宣告的 `ordered` 比（{@link compareExpressionValue}），`optional` 的公式沒有值時是 null；Predicate 的是 boolean。`inputs` 要有寫到的公式和 Predicate 用到的名詞。
 */
export interface ExpressionMutantVector {
	inputs: ExpressionInputs
	formulas?: Readonly<Record<string, ExpressionExpectedValue | null>>
	predicates?: Readonly<Record<string, boolean>>
}

/** 分得出原本的定義和 mutant 的一組輸入：`formula` 或 `predicate` 是被改的那一個，`before`、`after` 是它在兩邊的結果。 */
export interface ExpressionMutantWitness {
	inputs: ExpressionInputs
	formula?: string
	predicate?: string
	before: ExpressionOutputValue | boolean
	after: ExpressionItemResult<ExpressionOutputValue | boolean>
}

/**
 * 一個 mutant 的結果：
 * - `killed`：有一個在原本的定義上一致的向量，在 mutant 上不一致（`vector` 是第一個這樣的向量的索引）。
 * - `equivalent`：原本求得出值的每一組輸入，mutant 都求得出同一個值，沒有向量抓得到；不算存活。`method` 是證明的方法。
 * - `survived`：沒有向量抓到。`witness` 是一組分得出兩邊的輸入（可以補成向量），`found` 是抽樣找到的還是證明層找到的，
 *   `minimal` 是它有沒有縮到局部最小。
 * - `unknown`：沒有向量抓到，抽樣沒找到分得出來的輸入，也證不出等價；`reason` 和 `diagnostics` 是證明沒有完成的原因。比對樣式的步數
 *   在輪到它之前就用完時也是（`reason` 是 `budget`）。
 */
export type ExpressionMutantVerdict
	= | { verdict: 'killed', vector: number }
		| { verdict: 'equivalent', method: ExpressionProofMethod }
		| { verdict: 'survived', found: 'sample' | 'proof', witness: ExpressionMutantWitness, minimal: boolean }
		| { verdict: 'unknown', reason: Exclude<ExpressionProofIncompleteReason, 'invalid'>, diagnostics: readonly ExpressionDiagnostic[] }

/** `status` 是 `incomplete` 時至少有一個 mutant 是 `unknown`。 */
export type ExpressionMutantAssessment
	= | { success: true, status: 'complete' | 'incomplete', truncated: boolean, results: readonly (ExpressionMutantVerdict & { mutant: ExpressionMutantChange & { path: SourcePath } })[] }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * 從根到被改的位置一路上的每一層（包含被改的比較自己）：`depth` 是這一層的 path 長度，`list` 是這一層所在的逐筆求值的 list
 * 名詞（`record` 名詞裡的清單是 `order.lines`；不在逐筆求值的地方時沒有），`item` 是這一層自己逐筆求值的 list（`sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver`、`collect`）。
 */
interface Frame {
	readonly predicate: boolean
	readonly value: ExpressionNode | ExpressionPredicate
	readonly list: Reach<string> | undefined
	readonly item?: Reach<string>
	readonly depth: number
}

/** 可以改的一處：一個數值字面值（`step` 是格點的小數位數）、一個沒有字面值的大小比較、一個量詞、`matches` 的樣式、一個 `foldCase`，或一個 `collect`（它的排序和 `where`）。 */
interface Site {
	readonly kind: 'formulas' | 'predicates'
	readonly owner: string
	readonly path: SourcePath
	readonly frames: readonly Frame[]
	readonly literal?: NumericLiteral
	readonly step?: number
	readonly operator?: Toggled
	readonly quantifier?: Extract<ExpressionPredicate, { op: Quantifier }>
	readonly matches?: Extract<ExpressionPredicate, { op: 'matches' }>
	readonly folded?: Extract<ExpressionNode, { op: 'foldCase' }>
	readonly collect?: ExpressionCollect
}

/** 這一層自己逐筆求值的 list。 */
function itemOf(value: ExpressionNode | ExpressionPredicate, outer: Reach<string> | undefined): Reach<string> | undefined {
	if (!('list' in value))
		return undefined
	const { list } = value
	const name = typeof list === 'string'
		? list
		: 'field' in list
			? [readFrom(list, outer), list.field, ...list.follow ?? []].join('.')
			: 'formula' in list ? list.formula : [list.noun, ...list.follow].join('.')
	return entering(name, value, outer)
}

const TOGGLED = { gt: 'gte', gte: 'gt', lt: 'lte', lte: 'lt' } as const

function isNumeric(node: ExpressionNode): node is { literal: NumericLiteral } {
	return 'literal' in node && (node.literal.type === 'integer' || node.literal.type === 'decimal' || node.literal.type === 'money' || node.literal.type === 'duration' || node.literal.type === 'instant')
}

/**
 * 照定義的順序（公式在前、Predicate 在後）和運算式裡由外到內、由左到右的順序，列出可以改的每一處。字面值直接是比較的
 * 一邊或 `in` 的選項時，格點是另一邊（`in` 是被測的那一邊）的小數位數：另一邊的值只落在那個格點上，移得比它細的字面值
 * 分不出來（整數和 `1.5` 比，`1.4` 和 `1.6` 都和原本的等價）。其他位置用字面值的值自己的小數位數（`2.0` 是 0 位）。
 * 大小比較有一邊直接是字面值時不另外互換比較子：在格點上 `gte v` 就是 `gt v−格點`，和改字面值重複。
 */
function* sitesOf(compiled: CompiledExpression, within: Within): Generator<Site> {
	const { definition } = compiled

	function* node(kind: Site['kind'], owner: string, value: ExpressionNode, path: SourcePath, frames: readonly Frame[], list: Reach<string> | undefined, scale?: number): Generator<Site> {
		if (isNumeric(value)) {
			yield { kind, owner, path, frames, literal: value.literal, step: scale ?? exact(numericLiteral(value.literal)).scale }
			return
		}
		if ('record' in value) {
			for (const [key, field] of Object.entries(value.record))
				yield* node(kind, owner, field, [...path, 'record', key], [...frames, { predicate: false, value, list, depth: path.length }], list)
			return
		}
		if (!('op' in value) || value.op === 'checked')
			return
		const item = itemOf(value, list)
		const inner = [...frames, { predicate: false, value, list, depth: path.length, ...(item ? { item } : {}) }]
		switch (value.op) {
			case 'foldCase':
				yield { kind, owner, path, frames: inner, folded: value }
				return yield* node(kind, owner, value.arg, [...path, 'arg'], inner, list)
			case 'round':
				return yield* node(kind, owner, value.arg, [...path, 'arg'], inner, list)
			case 'count':
				if ('arg' in value)
					return yield* node(kind, owner, value.arg, [...path, 'arg'], inner, list)
				if (value.where)
					yield* predicate(kind, owner, value.where, [...path, 'where'], inner, item)
				return
			case 'unionOver':
			case 'intersectOver':
				return yield* node(kind, owner, value.of, [...path, 'of'], inner, item)
			case 'if':
				yield* predicate(kind, owner, value.condition, [...path, 'condition'], inner, list)
				yield* node(kind, owner, value.then, [...path, 'then'], inner, list)
				return yield* node(kind, owner, value.else, [...path, 'else'], inner, list)
			case 'sum':
				if (value.where)
					yield* predicate(kind, owner, value.where, [...path, 'where'], inner, item)
				return yield* node(kind, owner, value.of, [...path, 'of'], inner, item)
			case 'collect':
				yield { kind, owner, path, frames: inner, collect: value }
				if (value.where)
					yield* predicate(kind, owner, value.where, [...path, 'where'], inner, item)
				for (const [index, { by }] of (value.orderBy ?? []).entries())
					yield* node(kind, owner, by, [...path, 'orderBy', index, 'by'], inner, item)
				if (value.limit)
					yield* node(kind, owner, value.limit, [...path, 'limit'], inner, list)
				if (value.of)
					yield* node(kind, owner, value.of, [...path, 'of'], inner, item)
				return
			default:
				for (const [index, arg] of value.args.entries())
					yield* node(kind, owner, arg, [...path, 'args', index], inner, list)
		}
	}

	function* predicate(kind: Site['kind'], owner: string, value: ExpressionPredicate, path: SourcePath, frames: readonly Frame[], list: Reach<string> | undefined): Generator<Site> {
		if ('predicate' in value)
			return
		const item = itemOf(value, list)
		const inner = [...frames, { predicate: true, value, list, depth: path.length, ...(item ? { item } : {}) }]
		switch (value.op) {
			case 'all':
			case 'any':
			case 'not':
				for (const [index, arg] of value.args.entries())
					yield* predicate(kind, owner, arg, [...path, 'args', index], inner, list)
				return
			case 'forall':
			case 'exists':
				yield { kind, owner, path, frames: inner, quantifier: value }
				return yield* predicate(kind, owner, value.holds, [...path, 'holds'], inner, item)
			case 'matches':
				yield { kind, owner, path, frames: inner, matches: value }
				return yield* node(kind, owner, value.args[0], [...path, 'args', 0], inner, list)
			case 'in':
				yield* node(kind, owner, value.args[0], [...path, 'args', 0], inner, list)
				for (const [index, option] of value.args[1].entries())
					yield* node(kind, owner, option, [...path, 'args', 1, index], inner, list, compiled.sides.get(JSON.stringify(path))?.[0])
				return
			default: {
				const sides = compiled.sides.get(JSON.stringify(path))
				if (value.op in TOGGLED && !value.args.some(isNumeric))
					yield { kind, owner, path, frames: inner, operator: value.op as Toggled }
				for (const [index, arg] of value.args.entries())
					yield* node(kind, owner, arg, [...path, 'args', index], inner, list, sides?.[1 - index])
			}
		}
	}

	for (const [name, formula] of Object.entries(definition.formulas ?? {})) {
		if (!within || within.formulas.has(name))
			yield* node('formulas', name, formula.expression as ExpressionNode, ['formulas', name, 'expression'], [], undefined)
	}
	for (const [name, item] of Object.entries(definition.predicates ?? {})) {
		if (!within || within.predicates.has(name))
			yield* predicate('predicates', name, item.predicate as ExpressionPredicate, ['predicates', name, 'predicate'], [], undefined)
	}
}

/** 把一個值裡 `path` 指到的地方換掉，沿路複製，其餘共用。 */
function replaced<T>(value: T, path: SourcePath, replacement: unknown): T {
	if (path.length === 0)
		return replacement as T
	const [key, ...rest] = path
	if (Array.isArray(value))
		return value.map((item, index) => index === key ? replaced(item, rest, replacement) : item) as T
	return { ...value as Record<string, unknown>, [key!]: replaced((value as Record<string, unknown>)[key!], rest, replacement) } as T
}

/**
 * 字面值移動一個格點（`step` 是格點的小數位數）；寫出來的位數是字面值的值和格點較細的一個，整數移出整數格點時改成 decimal。
 * duration、instant 依秒數移動，寫成正規的 ISO 8601；instant 移出可以寫的範圍時寫不出來，值是空的，通不過定義檢查，不產生這個 mutant。
 */
function shifted(literal: NumericLiteral, step: number, delta: bigint): NumericLiteral {
	const kind = timeOf(literal)
	const value = exact(numericLiteral(literal))
	const scale = Math.max(step, value.scale)
	const moved = format({ n: value.n * 10n ** BigInt(scale - value.scale) + delta * 10n ** BigInt(scale - step), scale }, scale)
	if (kind)
		return { ...literal, value: shownNumber(kind, moved) } as NumericLiteral
	return { ...literal, ...(literal.type === 'integer' && scale > 0 ? { type: 'decimal' } : {}), value: moved } as NumericLiteral
}

/** 一個 mutant 和判斷它要用的東西：改的位置、改過的那個節點和驗證過的 handle。 */
interface Candidate {
	readonly mutant: ExpressionMutant
	readonly site: Site
	readonly replacement: ExpressionNode | ExpressionPredicate
	readonly handle: ValidatedExpressionDefinition
}

/** 找出改了也沒差的樣式時，全部的位置總共最多走幾步；用完之後一律當成有差。 */
const MAX_VARIANT_STEPS = 5_000_000
/** 判斷一個 mutant 時求值和縮小最多比對幾步樣式，和一次判斷的全部 mutant 總共最多幾步。 */
const MAX_MUTANT_STEPS = 5_000_000
const MAX_ASSESSMENT_STEPS = 50_000_000

/** 一處的每一種改法；改了之後通不過定義檢查的（例如超過位數的上限）不產生。 */
function* candidatesOf(compiled: CompiledExpression, within: Within): Generator<Candidate> {
	const comparing: StepBudget = { left: MAX_VARIANT_STEPS }
	for (const site of sitesOf(compiled, within)) {
		// `at` 是在被換掉的節點裡改的那一處。
		const changes: (ExpressionMutantChange & { replacement: ExpressionNode | ExpressionPredicate, at?: SourcePath })[] = []
		if (site.literal) {
			for (const [change, delta] of [['decrease', -1n], ['increase', 1n]] as const) {
				const after = shifted(site.literal, site.step!, delta)
				changes.push({ change, before: site.literal, after, replacement: { literal: after } })
			}
		}
		else if (site.matches) {
			// 改了之後符合的文字完全相同的（例如 `(?:a*)*` 裡面的 `*` 改成 `+`）不產生：沒有輸入分得出來。
			for (const after of patternVariants(site.matches.pattern)) {
				if (samePattern(site.matches.pattern, after, comparing) !== true)
					changes.push({ change: 'pattern', before: site.matches.pattern, after, replacement: { ...site.matches, pattern: after } })
			}
		}
		else if (site.folded) {
			changes.push({ change: 'caseSensitive', before: site.folded.letters, after: 'none', replacement: site.folded.arg })
		}
		else if (site.collect) {
			const { where, orderBy = [], ...rest } = site.collect
			const filter = where ? { where } : {}
			for (const [index, key] of orderBy.entries()) {
				const at = ['orderBy', index]
				const others = orderBy.filter((_, other) => other !== index)
				// 有順序的清單拿掉最後一層就照原本的順序；沒有順序的通不過定義檢查，不產生。
				const before = key.direction ?? 'asc'
				changes.push({ change: 'orderKey', before, after: 'none', at, replacement: { ...rest, ...filter, ...(others.length > 0 ? { orderBy: others } : {}) } })
				const after = before === 'asc' ? 'desc' : 'asc'
				changes.push({ change: 'direction', before, after, at, replacement: { ...site.collect, orderBy: orderBy.map((other, place) => place === index ? { ...key, direction: after } : other) } })
			}
			if (where)
				changes.push({ change: 'where', before: 'where', after: 'none', at: ['where'], replacement: { ...rest, ...(orderBy.length > 0 ? { orderBy } : {}) } })
		}
		else if (site.quantifier) {
			const { op } = site.quantifier
			const after = op === 'forall' ? 'exists' : 'forall'
			changes.push({ change: 'quantifier', before: op, after, replacement: { ...site.quantifier, op: after } })
		}
		else {
			const comparison = site.frames.at(-1)!.value as { op: Toggled, args: readonly [ExpressionNode, ExpressionNode] }
			const after = TOGGLED[site.operator!]
			changes.push({ change: 'toggle', before: site.operator!, after, replacement: { op: after, args: comparison.args } })
		}
		for (const { replacement, at = [], ...change } of changes) {
			const definition = replaced(compiled.definition as ExpressionDefinition, site.path, replacement)
			const defined = defineExpression(definition, { limits: compiled.limits })
			if (defined.valid)
				yield { mutant: { ...change, path: [...site.path, ...at], definition }, site, replacement, handle: defined.data }
		}
	}
}

/** 最多 `limit` 個 mutant；只產生到知道還有沒有更多為止。 */
function limited(compiled: CompiledExpression, limit: number, within: Within): { candidates: Candidate[], truncated: boolean } {
	const found: Candidate[] = []
	for (const candidate of candidatesOf(compiled, within)) {
		if (found.length === limit)
			return { candidates: found, truncated: true }
		found.push(candidate)
	}
	return { candidates: found, truncated: false }
}

function readLimit(options: ExpressionMutantOptions): number {
	const limit = options.limit ?? DEFAULT_EXPRESSION_MUTANT_LIMIT
	if (!Number.isSafeInteger(limit) || limit < 0)
		throw new RangeError('Invalid expression mutant option: limit.')
	return limit
}

/** 檢查 `within` 的寫法：`{ formulas?, predicates? }`，各是定義裡有的名稱。 */
function readWithin(options: ExpressionMutantOptions, definition: CompiledExpression['definition']): { within: Within } | ExpressionDiagnostic {
	const bad = (path: SourcePath, message: string): ExpressionDiagnostic => diagnostic('QUERY_INVALID', ['within', ...path], message)
	const within: unknown = options.within
	if (within === undefined)
		return { within: undefined }
	if (!isObject(within) || Object.keys(within)
		.some(key => key !== 'formulas' && key !== 'predicates')) {
		return bad([], 'Expected an object with formulas and predicates')
	}
	const sets = { formulas: new Set<string>(), predicates: new Set<string>() }
	for (const kind of ['formulas', 'predicates'] as const) {
		const names = within[kind] ?? []
		if (!Array.isArray(names))
			return bad([kind], 'Expected an array of names')
		for (const [index, name] of names.entries()) {
			if (typeof name !== 'string' || !Object.hasOwn(definition[kind] ?? {}, name))
				return bad([kind, index], `Unknown ${kind === 'formulas' ? 'formula' : 'predicate'} ${JSON.stringify(name)}`)
			sets[kind].add(name)
		}
	}
	return { within: sets }
}

const notValidated = { success: false as const, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Mutants require a validated definition')] }

/**
 * 產生運算式的 mutant：每個 mutant 只改公式或 Predicate 裡的一處（性質不改），數值字面值往下或往上一個格點、大小比較的
 * 比較子互換、量詞互換、`matches` 的樣式改一處重複的次數、拿掉 `foldCase`，或 `collect` 少一層排序、一層排序反向、拿掉 `where`。照定義和運算式的順序產生，最多 `options.limit` 個（預設 200），還有更多時 `truncated` 是 true。
 */
export function generateExpressionMutants(handle: ValidatedExpressionDefinition, options: ExpressionMutantOptions = {}): ExpressionMutants {
	const limit = readLimit(options)
	const compiled = getCompiled(handle)
	if (!compiled)
		return notValidated
	const read = readWithin(options, compiled.definition)
	if ('code' in read)
		return { success: false, diagnostics: [read] }
	const { candidates, truncated } = limited(compiled, limit, read.within)
	return { success: true, mutants: candidates.map(candidate => candidate.mutant), truncated }
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 檢查測試向量的寫法：每個向量是 `{ inputs, formulas?, predicates? }`，`formulas` 和 `predicates` 只能寫定義裡有的名稱。
 * 輸入不合法、或預期的值和型別對不上，不是寫法的錯誤，只是那個向量在任何定義上都不一致。
 */
function readVectors(vectors: unknown, definition: CompiledExpression['definition']): readonly ExpressionMutantVector[] | ExpressionDiagnostic {
	const bad = (path: SourcePath, message: string): ExpressionDiagnostic => diagnostic('QUERY_INVALID', ['vectors', ...path], message)
	if (!Array.isArray(vectors))
		return bad([], 'Expected an array of test vectors')
	for (const [index, vector] of vectors.entries()) {
		if (!isObject(vector) || Object.keys(vector)
			.some(key => key !== 'inputs' && key !== 'formulas' && key !== 'predicates')) {
			return bad([index], 'Expected a test vector with inputs, formulas and predicates')
		}
		if (!isObject(vector.inputs))
			return bad([index, 'inputs'], 'Expected an object of input values')
		for (const kind of ['formulas', 'predicates'] as const) {
			const expected = vector[kind] ?? {}
			if (!isObject(expected))
				return bad([index, kind], 'Expected an object of expected values')
			for (const [name, value] of Object.entries(expected)) {
				if (!Object.hasOwn(definition[kind] ?? {}, name))
					return bad([index, kind, name], `Unknown ${kind === 'formulas' ? 'formula' : 'predicate'} ${JSON.stringify(name)}`)
				if (typeof value !== 'boolean' && (kind === 'predicates' || (value !== null && !isExpected(value))))
					return bad([index, kind, name], kind === 'formulas' ? 'Expected a decimal string, an enum value, text, an ISO 8601 time, a list of set values, a boolean, an object with the fields of a record, or null for no value' : 'Expected a boolean')
			}
		}
	}
	return vectors as readonly ExpressionMutantVector[]
}

function isExpected(value: unknown): value is ExpressionExpectedValue {
	if (typeof value === 'string' || typeof value === 'boolean')
		return true
	return Array.isArray(value)
		? value.every(item => typeof item === 'string') || value.every(item => isObject(item) && isExpected(item))
		: isObject(value) && Object.values(value)
			.every(isExpected)
}

/**
 * 兩個值的關係，每一份清單照它自己的宣告比。`unordered` 也算相同：只有沒有宣告 `ordered` 的清單順序不同，另外分出來讓呼叫端可以提醒「這份清單沒有宣告順序」。有宣告的順序不同是 `different`。
 */
export type ExpressionValueRelation = 'same' | 'unordered' | 'different'

/** 輸入的寫法、預期值和求值的結果換成同一種寫法；值不合型別時是 undefined。`sorted` 是沒有宣告 `ordered` 的清單不管順序。 */
function normal(definition: CompiledExpression['definition'], type: FieldType, value: unknown, sorted: boolean): string | undefined {
	const object = (fields: RecordType['fields'], item: unknown): string | undefined => {
		if (!isObject(item) || Object.keys(item)
			.some(key => !Object.hasOwn(fields, key))) {
			return undefined
		}
		const cells = Object.keys(fields)
			.sort()
			.map(key => Object.hasOwn(item, key) ? normal(definition, fields[key]!, item[key], sorted) : mayLack(fields[key]!) ? '' : undefined)
		return cells.includes(undefined) ? undefined : JSON.stringify(cells)
	}
	if (isRecordType(type))
		return object(type.fields, value)
	if (isListType(type)) {
		const items = Array.isArray(value) ? value.map(item => object(type.fields, item)) : [undefined]
		return items.includes(undefined) ? undefined : JSON.stringify(sorted && !isOrdered(type) ? items.sort() : items)
	}
	if (isOpenSet(type)) {
		// 元素照它的型別換成正規的寫法（`1` 和 `1.0` 是同一個整數）；集合不管順序。
		const items = Array.isArray(value) ? value.map(item => normal(definition, elementType(definition, type), item, sorted)) : [undefined]
		return items.includes(undefined) ? undefined : JSON.stringify(items.sort())
	}
	const scalar = fieldScalar(definition, type)
	if (scalar.type === 'boolean' || scalar.type === 'enum' || scalar.type === 'text')
		return (scalar.type === 'boolean' ? typeof value === 'boolean' : typeof value === 'string') ? JSON.stringify(value) : undefined
	if (scalar.type === 'set')
		return Array.isArray(value) && value.every(item => typeof item === 'string') ? JSON.stringify([...value].sort()) : undefined
	if (typeof value !== 'string')
		return undefined
	const text = scalar.type === 'duration' || scalar.type === 'instant' ? secondsOf(scalar.type, value) : NUMBER.test(value) ? value : undefined
	return text === undefined ? undefined : canonicalDecimal(text)
}

/**
 * 一個公式的兩個值（輸入的寫法；沒有值是 null）的關係。連順序都一樣是 `same`，照定義相同、但是有清單的順序不一樣是 `unordered`，其他的和值不合型別時是 `different`。
 */
function relation(definition: CompiledExpression['definition'], type: FieldType, a: unknown, b: unknown): ExpressionValueRelation {
	if (a === null || b === null)
		return a === b ? 'same' : 'different'
	const equal = (sorted: boolean): boolean => {
		const found = normal(definition, type, a, sorted)
		return found !== undefined && found === normal(definition, type, b, sorted)
	}
	return equal(false) ? 'same' : equal(true) ? 'unordered' : 'different'
}

/** 求值的結果和預期的值的關係；`formula` 是已驗證的定義裡的公式。 */
export function compareExpressionValue(handle: ValidatedExpressionDefinition, formula: string, value: ExpressionOutputValue, expected: ExpressionExpectedValue | null): ExpressionValueRelation {
	const definition = getCompiled(handle)?.definition
	const type = definition?.formulas && Object.hasOwn(definition.formulas, formula) ? definition.formulas[formula]!.type as FieldType : undefined
	return definition && type
		? holdsList(type) || holdsOpenSetType(type)
			? relation(definition, type, value.type === 'absent' ? null : expectedOf(value), expected)
			: sameValue(value, expected) ? 'same' : 'different'
		: 'different'
}

/**
 * 結果和預期的值相同：數值依數學上的值比較，duration、instant 依秒數比較（ISO 8601 的寫法可以不同，`PT24H` 和 `P1D` 相同），
 * 集合不管順序。
 */
function sameValue(value: ExpressionOutputValue | boolean, expected: ExpressionExpectedValue | null): boolean {
	// 沒有值的預期寫 null（D498 (1)）。
	if (typeof value !== 'boolean' && value.type === 'absent')
		return expected === null
	if (typeof value !== 'boolean' && value.type === 'record') {
		return isObject(expected) && Object.keys(expected).length === Object.keys(value.fields).length && Object.entries(value.fields)
			.every(([key, field]) => Object.hasOwn(expected, key) && sameValue(field, expected[key]!))
	}
	if (typeof value === 'boolean' || value.type === 'boolean' || value.type === 'enum' || value.type === 'text')
		return (typeof value === 'boolean' ? value : value.value) === expected
	// 裡面有清單的用 {@link relation} 比。
	if (value.type === 'list')
		return notLowered()
	if (value.type === 'set')
		return Array.isArray(expected) && expected.length === value.values.length && value.values.every(item => (expected as readonly unknown[]).includes(item))
	if (typeof expected !== 'string')
		return false
	if (value.type === 'duration' || value.type === 'instant') {
		const seconds = secondsOf(value.type, expected)
		return seconds !== undefined && compareDecimal(secondsOf(value.type, value.value)!, seconds) === 0
	}
	return NUMBER.test(expected) && compareDecimal(value.value, expected) === 0
}

/** 兩個結果相同（mutant 和原本的定義比）。 */
function sameOutput(handle: ValidatedExpressionDefinition, owner: string, a: ExpressionOutputValue | boolean, b: ExpressionOutputValue | boolean): boolean {
	if (typeof a === 'boolean' || typeof b === 'boolean')
		return a === b
	return compareExpressionValue(handle, owner, a, b.type === 'absent' ? null : expectedOf(b)) !== 'different'
}
function expectedOf(value: Exclude<ExpressionOutputValue, { type: 'absent' }>): ExpressionExpectedValue {
	if (value.type === 'list')
		return value.items.map(item => expectedOf(item) as ExpressionExpectedRecord)
	if (value.type !== 'record')
		return value.type === 'set' ? value.values : value.value
	// 沒有值的欄位不列。
	return Object.fromEntries(Object.entries(value.fields)
		.map(([key, field]) => [key, expectedOf(field as Exclude<ExpressionOutputValue, { type: 'absent' }>)]))
}

/** 向量和一份定義的關係：寫到的每個公式和 Predicate 都求得出值，而且和預期的相同時是 `same` 或 `unordered`（{@link ExpressionValueRelation}，兩個都是一致），其他的是 `different`。 */
function consistency(handle: ValidatedExpressionDefinition, vector: ExpressionMutantVector): ExpressionValueRelation {
	const result = evaluateExpression(handle, vector.inputs, { formulas: Object.keys(vector.formulas ?? {}), predicates: Object.keys(vector.predicates ?? {}) })
	if (!result.success)
		return 'different'
	const found = (['formulas', 'predicates'] as const).flatMap(kind => Object.entries(vector[kind] ?? {})
		.map(([name, expected]): ExpressionValueRelation => {
			const item = result[kind][name]!
			if (item.status !== 'value')
				return 'different'
			return typeof item.value === 'boolean' ? item.value === expected ? 'same' : 'different' : compareExpressionValue(handle, name, item.value, expected)
		}))
	return found.includes('different') ? 'different' : found.includes('unordered') ? 'unordered' : 'same'
}

function definite({ range, mayBeAbsent }: Analyzed<ValueRange>): string | undefined {
	// 可能沒有值時不確定（D498 (1)）。
	if (mayBeAbsent || range.kind === 'none')
		return undefined
	if (range.kind === 'boolean')
		return range.mayBeTrue === range.mayBeFalse ? undefined : String(range.mayBeTrue)
	if (range.kind === 'enum' || range.kind === 'text')
		return range.values?.length === 1 ? range.values[0] : undefined
	if (range.kind === 'set')
		return undefined
	return range.lower && range.upper && compare(range.lower, range.upper) === 0 ? `${range.lower.n}e-${range.lower.scale}` : undefined
}

/**
 * 區間分析看得出來改了也沒差：被改的位置求值時走不到（`if` 的條件確定選另一支、`all` 和 `any` 在它前面就確定短路、
 * `sum`、`collect` 的篩選條件確定不成立），或它外面有一層在兩邊的值都確定而且相同、改過之後也不會失敗（例如門檻在範圍外的比較）。
 * 原本那一層會不會失敗不用看：原本求不出值的輸入本來就不算。
 */
function unobservable(analysis: RangeAnalysis, candidate: Candidate): boolean {
	const { site, replacement } = candidate
	for (const frame of site.frames) {
		const within = site.path.slice(frame.depth)
		const inside = (value: ExpressionNode | ExpressionPredicate): Analyzed<ValueRange> =>
			frame.predicate ? analysis.truth(value as ExpressionPredicate, frame.list) : analysis.analyzed(value as ExpressionNode, frame.list)
		const before = inside(frame.value)
		const after = inside(replaced(frame.value, within, replacement))
		const pinned = definite(before)
		if (!after.mayFail && pinned !== undefined && pinned === definite(after))
			return true
		// 這一層的哪一個子節點通往被改的位置；被改的比較自己那一層沒有。
		const value = frame.value
		if (!('op' in value) || within.length === 0)
			continue
		if (value.op === 'if' && within[0] !== 'condition') {
			const condition = analysis.truth(value.condition, frame.list).range
			if (within[0] === 'then' ? !condition.mayBeTrue : !condition.mayBeFalse)
				return true
		}
		if ((value.op === 'sum' || value.op === 'collect') && (within[0] === 'of' || within[0] === 'orderBy') && value.where && !analysis.truth(value.where, frame.item).range.mayBeTrue)
			return true
		if (value.op === 'all' || value.op === 'any') {
			const stops = value.args.slice(0, within[1] as number)
				.some((arg) => {
					const { range } = analysis.truth(arg, frame.list)
					return value.op === 'all' ? !range.mayBeTrue : !range.mayBeFalse
				})
			if (stops)
				return true
		}
	}
	return false
}

const AFTER = '#after'
const SAME = '#same'
const OK = '#ok'

/**
 * 把改過的公式（或 Predicate）放進原本的定義，寫成證明層的兩個問題：`same` 是「兩邊都求得出值時值相同」，`defined` 是
 * 「原本求得出值時改過的也求得出」。兩個都證得出來，就沒有輸入分得出兩邊。用到 `record` 的定義加上改過的那一份之後，展開可能超過上限，這時是 undefined。
 *
 * `bySource` 是整份清單只比是不是同一份：便宜很多，證得出來就算數；反例要用求值器確認，確認不了時再照內容問一次。
 */
function goalsOf(compiled: CompiledExpression, candidate: Candidate, bySource: boolean): { same: Goal, defined: Goal } | undefined {
	const { definition } = compiled
	const { site } = candidate
	const root: SourcePath = site.path.slice(0, 3)
	const formulas: Record<string, ExpressionFormula> = { ...definition.formulas as Record<string, ExpressionFormula> }
	const predicates: Record<string, ExpressionPredicateDefinition> = { ...definition.predicates as Record<string, ExpressionPredicateDefinition> }
	const not = (value: ExpressionPredicate): ExpressionPredicate => ({ op: 'not', args: [value] })
	if (site.kind === 'formulas') {
		const original = definition.formulas![site.owner]! as ExpressionFormula
		formulas[AFTER] = { type: original.type, expression: replaced(original.expression, site.path.slice(3), candidate.replacement) }
		const [before, after]: [ExpressionNode, ExpressionNode] = [{ formula: site.owner }, { formula: AFTER }]
		// 集合不能用 `eq` 比，相等是互相包含（D466）；`optional` 的公式兩邊都沒有值也算相同（D498 (1)）。
		const equal: ExpressionPredicate = original.type.type === 'set' ? { op: 'all', args: [{ op: 'subset', args: [before, after] }, { op: 'subset', args: [after, before] }] } : { op: 'eq', args: [before, after] }
		const given = (item: ExpressionNode): ExpressionPredicate => ({ op: 'isPresent', args: [item] })
		predicates[SAME] = { predicate: (original.type as ExpressionOptional).optional ? { op: 'any', args: [{ op: 'all', args: [given(before), given(after), equal] }, { op: 'all', args: [not(given(before)), not(given(after))] }] } : equal }
	}
	else {
		const original = definition.predicates![site.owner]! as ExpressionPredicateDefinition
		const before: ExpressionPredicate = { predicate: site.owner }
		const after: ExpressionPredicate = { predicate: AFTER }
		predicates[AFTER] = { predicate: replaced(original.predicate, site.path.slice(3), candidate.replacement) }
		predicates[SAME] = { predicate: { op: 'any', args: [{ op: 'all', args: [before, after] }, { op: 'all', args: [not(before), not(after)] }] } }
		// 原本的 Predicate 求得出值：它成立或不成立。
		predicates[OK] = { predicate: { op: 'any', args: [before, not(before)] } }
	}
	const derived = compileWithRecords({ nouns: definition.nouns as ExpressionDefinition['nouns'], formulas, predicates }, compiled.limits, false, bySource ? SAME : undefined)
	if (!('order' in derived) && derived[0]!.code === 'DEFINITION_LIMIT')
		return undefined
	// mutant 已經通過定義檢查，多出來的公式和 Predicate 一定也通過；不通過是這個檔案的錯。
	if (!('order' in derived))
		throw new Error(`Internal error: the mutant at ${JSON.stringify(site.path)} does not compile: ${JSON.stringify(derived)}`)
	const { lowered } = derived
	const name = (formula: string): string => lowered ? wholeOf(lowered, formula) : formula
	const shared = {
		compiled: lowered?.compiled ?? derived,
		subject: site.path,
		// 改過的複本和原本的結構相同，位置直接對回去；其他多出來的 Predicate 指到被改的位置。
		locate: (found: SourcePath): SourcePath => {
			const path = lowered ? originOf(lowered, found).path : found
			return path[1] === AFTER ? [...root.slice(0, 2), ...path.slice(2)] : path[1] === SAME || path[1] === OK ? site.path : path
		},
	}
	return {
		same: { ...shared, kind: 'always', predicate: SAME, assume: [], require: [] },
		defined: site.kind === 'formulas'
			? { ...shared, kind: 'defined', formula: name(AFTER), assume: [], require: [name(site.owner)] }
			: { ...shared, kind: 'defined', predicate: AFTER, assume: [OK], require: [] },
	}
}

/**
 * 對測試向量判斷每個 mutant（D345 第 4 點、D360）。有一個在原本的定義上一致的向量，在 mutant 上不一致，就是 `killed`。
 * 沒有的話：區間分析或證明層證明沒有輸入分得出兩邊是 `equivalent`；抽樣或證明層找到分得出來的輸入是 `survived`，附上
 * 那組輸入；都沒有是 `unknown`。抽樣的設定和抽樣檢查相同，`limits` 是證明的上限，`limit` 是最多幾個 mutant。同一份定義、
 * 向量和設定，結果一定相同。
 */
export function assessExpressionMutants(handle: ValidatedExpressionDefinition, vectors: readonly ExpressionMutantVector[], options: ExpressionMutantOptions & ExpressionSamplingOptions & { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionMutantAssessment {
	const { limit: _, within: _within, limits: proofLimits, ...sampling } = options
	const limit = readLimit(options)
	const limits = readProofLimits(proofLimits)
	const compiled = getCompiled(handle)
	if (!compiled)
		return notValidated
	const checked = readVectors(vectors, compiled.definition)
	if ('code' in checked)
		return { success: false, diagnostics: [checked] }
	// 在原本的定義上就不一致的向量，什麼 mutant 都不算它抓到的。
	const usable = checked.map((vector, index) => [index, vector] as const)
		.filter(([, vector]) => consistency(handle, vector) !== 'different')
	const read = readWithin(options, compiled.definition)
	if ('code' in read)
		return { success: false, diagnostics: [read] }
	const analysis = rangesOf(coreOf(handle, compiled).compiled, 'refined')
	const { candidates, truncated } = limited(compiled, limit, read.within)
	let left = MAX_ASSESSMENT_STEPS
	const results = candidates.map((candidate) => {
		const { definition: _definition, ...mutant } = candidate.mutant
		const share = Math.min(left, MAX_MUTANT_STEPS)
		const steps: StepBudget = { left: share }
		const verdict = verdictOf(handle, compiled, candidate, usable, analysis, sampling, limits, steps)
		left -= share - steps.left
		return { ...verdict, mutant }
	})
	return { success: true, status: results.some(result => result.verdict === 'unknown') ? 'incomplete' : 'complete', truncated, results }
}

/** 一個 mutant 的結果；`usable` 是在原本的定義上一致的向量和它們的索引。 */
function verdictOf(
	handle: ValidatedExpressionDefinition,
	compiled: CompiledExpression,
	candidate: Candidate,
	usable: readonly (readonly [number, ExpressionMutantVector])[],
	analysis: RangeAnalysis,
	sampling: ExpressionSamplingOptions,
	limits: ExpressionProofLimits,
	steps: StepBudget,
): ExpressionMutantVerdict {
	const { site } = candidate
	const unfinished: ExpressionMutantVerdict = { verdict: 'unknown', reason: 'budget', diagnostics: [diagnostic('SAMPLE_LIMIT', site.path, 'Matching the patterns ran out of steps before this mutant was assessed', 'incomplete')] }
	for (const [index, vector] of usable) {
		const kept = spend(steps, () => consistency(candidate.handle, vector))
		if (kept === undefined)
			return unfinished
		if (kept === 'different')
			return { verdict: 'killed', vector: index }
	}
	// 值域是在展開之後的定義上算的，只看得懂沒有用到 `record` 的公式和 Predicate；其他的由證明層判斷。
	if ((!compiled.lowered || compiled.lowered.unchanged.has(`${site.kind}:${site.owner}`)) && unobservable(analysis, candidate))
		return { verdict: 'equivalent', method: 'interval' }
	if (steps.left === 0)
		return unfinished
	const [core, changed] = [coreOf(handle, compiled), coreOf(candidate.handle, getCompiled(candidate.handle)!)]
	const whole = core.whole(site.kind, site.owner)
	const target = { kind: 'defined' as const, ...(site.kind === 'formulas' ? { formula: whole } : { predicate: whole }) }
	// 拿掉 `where` 或一層排序之後，mutant 用到的名詞可能比原本少；兩邊都要求得出值。
	const nouns = [...new Set([core.compiled, changed.compiled].flatMap(item => claimNouns(item, target)))].sort()
	const request = { formulas: site.kind === 'formulas' ? [site.owner] : [], predicates: site.kind === 'predicates' ? [site.owner] : [] }
	/** 原本求得出值，而 mutant 求不出或值不同時，回傳兩邊的結果。 */
	const compared = (found: ExpressionInputs): Pick<ExpressionMutantWitness, 'before' | 'after'> | undefined => {
		const inputs = core.inputs(found)
		const before = evaluateExpression(handle, inputs, request)
		if (!before.success || before[site.kind][site.owner]!.status !== 'value')
			return undefined
		const value = (before[site.kind][site.owner] as { value: ExpressionOutputValue | boolean }).value
		const after = evaluateExpression(candidate.handle, inputs, request)
		const item: ExpressionItemResult<ExpressionOutputValue | boolean> = after.success ? after[site.kind][site.owner]! : { status: 'failed', diagnostic: after.diagnostics[0]! }
		const same = item.status === 'value' && sameOutput(handle, site.owner, item.value, value)
		return same ? undefined : { before: value, after: item }
	}
	const survived = (found: 'sample' | 'proof', start: ExpressionInputs): ExpressionMutantVerdict => {
		// mutant 的定義裡有改過的字面值，縮小時用它的門檻。
		const { inputs, minimal } = shrinkInputs(changed.compiled, target, start, item => compared(item) !== undefined, sampling, steps, nouns)
		return { verdict: 'survived', found, witness: { inputs: core.inputs(inputs), [site.kind === 'formulas' ? 'formula' : 'predicate']: site.owner, ...compared(inputs)! }, minimal }
	}
	// 從 mutant 的定義抽樣：改過的字面值和它兩側的格點都在候選值裡。
	const stream = inputStream(changed.compiled, target, sampling, nouns)
	for (let count = 0; count < stream.samples; count++) {
		const inputs = stream.next()
		const found = spend(steps, () => ({ different: compared(inputs) !== undefined }))
		// 比對樣式的步數用完時不再抽樣，問證明層。
		if (!found)
			break
		if (found.different)
			return survived('sample', inputs)
	}
	const oversized: ExpressionMutantVerdict = { verdict: 'unknown', reason: 'budget', diagnostics: [diagnostic('PROOF_LIMIT', site.path, 'The definition and its mutant together exceed the node or depth limit once their records are written out field by field', 'incomplete')] }
	// 清單公式兩邊是兩個公式，不會是同一份，直接照內容問。
	const type = site.kind === 'formulas' ? compiled.definition.formulas![site.owner]!.type as FieldType : undefined
	const lists = type !== undefined && !isListType(type) && holdsList(type)
	const goals = goalsOf(compiled, candidate, lists)
	if (!goals)
		return oversized
	const pending: { readonly goal: Goal, readonly bySource: boolean }[] = [{ goal: goals.same, bySource: lists }, { goal: goals.defined, bySource: false }]
	let method: ExpressionProofMethod = 'interval'
	while (pending.length > 0) {
		const { goal, bySource } = pending.shift()!
		const solved = solveGoal(goal, limits)
		if (solved.status === 'incomplete')
			return { verdict: 'unknown', reason: solved.reason as Exclude<ExpressionProofIncompleteReason, 'invalid'>, diagnostics: solved.diagnostics.map(issue => closeIssue(compiled, issue)) }
		if (solved.status === 'candidate') {
			// 編碼用不到的名詞補上預設值；用求值器確認真的分得出來才算。
			const inputs = completed(core.compiled, claimNouns(core.compiled, target), solved.inputs)
			if (compared(inputs))
				return survived('proof', inputs)
			if (bySource) {
				// 兩份不同的清單，內容可能一定相同。
				const contents = goalsOf(compiled, candidate, false)
				if (!contents)
					return oversized
				pending.unshift({ goal: contents.same, bySource: false })
				continue
			}
			return { verdict: 'unknown', reason: 'unconfirmed', diagnostics: [diagnostic('PROOF_LIMIT', site.path, 'A candidate input that tells the mutant apart could not be confirmed by evaluation', 'incomplete')] }
		}
		if (solved.method === 'linear')
			method = 'linear'
	}
	return { verdict: 'equivalent', method }
}
