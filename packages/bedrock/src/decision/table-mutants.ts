import type { ValidatedDecisionTable } from './table'
// 決策表的 mutant（D345）：一次只改一處數值儲存格，端點往下或往上一個格點、開閉互換；對一組測試向量
// 判斷每個 mutant 有沒有被抓到。至少有一個向量在原本的表上一致、在 mutant 上不一致就算抓到；比較證明每個可能的輸入
// 結果都不變的 mutant 是等價的，不算存活。語意見 docs/decision/table-analysis.md 的「mutant」。
import type { PreparedTable } from './table-analysis'
import type { Box } from './table-box'
import type { CompiledCell, CompiledTable, CompiledWhen, TableValue, UnitRange } from './table-define'
import type { DecisionTable, DecisionTableAnalysisOptions, DecisionTableBound, DecisionTableCondition, DecisionTableInterval, DecisionTableMutant, DecisionTableMutantAssessment, DecisionTableMutantOptions, DecisionTableMutants, DecisionTableMutantVerdict, DecisionTableOutcome, DecisionTableVector } from './table-types'
import type { DecisionDiagnostic, DecisionLiteral } from './types'
import { numberPattern } from '../core/decimal'
import { canonicalDecimal, compareDecimal, fromUnits, toUnits } from '../core/lattice'
import { isCurrency } from '../core/scalar'
import { compiledTable, isAbsentInput, matchCompiled } from './table'
import { decide, decideMatched, DEFAULT_TABLE_LIMITS, literalKey, notValidated, outcome, possibleRegion, prepareTable, readOptions, refine } from './table-analysis'
import { BoxBudget, BoxLimit, boxPoint, intersectRegion, subtractRegion, whenBox } from './table-box'
import { ABSENT, compileCondition, isAbsence, withinRange } from './table-define'

/** 預設最多產生幾個 mutant（實作細節）。 */
export const DEFAULT_MUTANT_LIMIT = 200

const numberRegex = new RegExp(numberPattern)
const TOGGLED = { gt: 'gte', gte: 'gt', lt: 'lte', lte: 'lt' } as const
type Side = keyof typeof TOGGLED

function shift(value: string, scale: number, delta: bigint): string {
	return canonicalDecimal(fromUnits(toUnits(value, scale)! + delta, scale))
}

/** 區間改一邊之後還合法（下界不大於上界）。 */
function validInterval(interval: DecisionTableInterval): boolean {
	const lower = interval.gt ?? interval.gte
	const upper = interval.lt ?? interval.lte
	return lower === undefined || upper === undefined || compareDecimal(lower, upper) <= 0
}

interface Change {
	readonly path: readonly (string | number)[]
	readonly change: DecisionTableMutant['change']
	readonly before: DecisionTableBound
	readonly after: DecisionTableBound
	readonly condition: DecisionTableCondition
}

/**
 * 一個條件的每一種改法：區間的每一邊往下、往上一格和開閉互換。單一的值 v 當成閉區間 v～v（D373）：往內移會變空，所以只有
 * 下端往下一格（v−格點～v）和上端往上一格（v～v+格點）。
 */
function changes(condition: DecisionTableCondition, scale: number, path: readonly (string | number)[]): Change[] {
	// 數值欄的條件是十進位字串或區間（define 已經檢查）。
	if (typeof condition === 'string') {
		const lower = shift(condition, scale, -1n)
		const upper = shift(condition, scale, 1n)
		return [
			{ path, change: 'decrease', before: { bound: 'value', value: condition }, after: { bound: 'gte', value: lower }, condition: { gte: lower, lte: condition } },
			{ path, change: 'increase', before: { bound: 'value', value: condition }, after: { bound: 'lte', value: upper }, condition: { gte: condition, lte: upper } },
		]
	}
	const result: Change[] = []
	const interval = condition as DecisionTableInterval
	for (const side of ['gt', 'gte', 'lt', 'lte'] as const) {
		const value = interval[side]
		if (value === undefined)
			continue
		const { [side]: _, ...rest } = interval
		const candidates: [DecisionTableMutant['change'], Side, string][] = [
			['decrease', side, shift(value, scale, -1n)],
			['increase', side, shift(value, scale, 1n)],
			['toggle', TOGGLED[side], value],
		]
		for (const [change, bound, after] of candidates) {
			const changed: DecisionTableInterval = { ...rest, [bound]: after }
			if (validInterval(changed))
				result.push({ path: [...path, side], change, before: { bound: side, value }, after: { bound, value: after }, condition: changed })
		}
	}
	return result
}

/** 一個 mutant 和產生它的位置：第幾條規則、哪一欄、聯集裡第幾個條件，以及改過的條件在格點上的閉區間（空的是 undefined）。 */
interface Candidate {
	readonly mutant: DecisionTableMutant
	readonly ruleIndex: number
	readonly name: string
	readonly position: number
	readonly condition: UnitRange | undefined
}

function clipLower(a: bigint | undefined, b: bigint | undefined): bigint | undefined {
	return b === undefined || a! > b ? a : b
}
function clipUpper(a: bigint | undefined, b: bigint | undefined): bigint | undefined {
	return b === undefined || a! < b ? a : b
}

/** 一個條件在格點上、欄的範圍裡涵蓋的值，寫成 key（空的時候是 `empty`）；只看這一個條件，常數時間。 */
function conditionKey(range: UnitRange | undefined, column: UnitRange): string {
	if (!range)
		return 'empty'
	const min = clipLower(range.min, column.min)
	const max = clipUpper(range.max, column.max)
	return min! > max! ? 'empty' : `${min ?? ''}:${max ?? ''}`
}

/**
 * 照規則、欄、聯集裡的條件的順序產生 mutant（只改規則的儲存格，不改不可能的組合，D372）。去重只看被改的那一個條件，
 * 每個候選是常數時間：在格點上 `gt v` 和 `gte v+格點` 相同，所以把改過的條件換成格點上、欄的範圍裡的閉區間，同一條規則、
 * 同一欄、同一個條件相同的只留第一個；和原本那個條件相同的（例如單一的值是欄的 `min` 時往下的那一個）不產生。聯集裡
 * 被其他條件蓋住、改了也不影響的 mutant 照樣產生，由判斷回報 `equivalent`。
 */
function* candidates(compiled: CompiledTable): Generator<Candidate> {
	const table = compiled.table
	for (const [ruleIndex, rule] of table.rules.entries()) {
		for (const [name, cell] of Object.entries(rule.when ?? {})) {
			const type = table.inputs[name]!
			if (type.type === 'boolean' || type.type === 'enum')
				continue
			const scale = type.type === 'integer' ? 0 : type.scale
			const column = compiled.numeric.get(name)!.range
			const items = Array.isArray(cell) ? cell as readonly DecisionTableCondition[] : [cell as DecisionTableCondition]
			for (const [position, condition] of items.entries()) {
				// 有沒有值的條件沒有端點可以改。
				if (isAbsence(condition))
					continue
				const path = ['rules', ruleIndex, 'when', name, ...(Array.isArray(cell) ? [position] : [])]
				const seen = new Set([conditionKey(compileCondition(condition, type)[0], column)])
				for (const item of changes(condition, scale, path)) {
					const range = compileCondition(item.condition, type)[0]
					const key = conditionKey(range, column)
					if (seen.has(key))
						continue
					seen.add(key)
					const replaced = Array.isArray(cell) ? items.map((other, index) => index === position ? item.condition : other) : item.condition
					const rules = table.rules.map((other, index) => index === ruleIndex ? { ...other, when: { ...other.when, [name]: replaced } } : other)
					yield { mutant: { rule: rule.id, path: item.path, change: item.change, before: item.before, after: item.after, table: { ...table, rules } }, ruleIndex, name, position, condition: range }
				}
			}
		}
	}
}

/** 最多 `limit` 個 mutant；只產生到知道還有沒有更多為止，很大的表不會先產生全部。 */
function limitedCandidates(compiled: CompiledTable, limit: number): { candidates: Candidate[], truncated: boolean } {
	const found: Candidate[] = []
	for (const candidate of candidates(compiled)) {
		if (found.length === limit)
			return { candidates: found, truncated: true }
		found.push(candidate)
	}
	return { candidates: found, truncated: false }
}

/** 最多 `limit` 個 mutant 和還有沒有更多。 */
export function tableMutants(compiled: CompiledTable, limit: number): { mutants: DecisionTableMutant[], truncated: boolean } {
	const { candidates: found, truncated } = limitedCandidates(compiled, limit)
	return { mutants: found.map(candidate => candidate.mutant), truncated }
}

function readLimit(options: Readonly<Record<string, unknown>>): number | { success: false, diagnostics: readonly DecisionDiagnostic[] } {
	if (!Object.hasOwn(options, 'limit'))
		return DEFAULT_MUTANT_LIMIT
	const limit = options.limit
	return Number.isSafeInteger(limit) && (limit as number) >= 0 ? limit as number : { success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['limit'], message: 'Expected a non-negative safe integer' }] }
}

/**
 * 產生決策表的 mutant：每個 mutant 只改一處數值儲存格（規則的條件；不可能的組合不改），端點往下或往上一個格點，或
 * 開閉互換；改了之後下界大於上界的不產生，語意相同的只留一個。最多 `options.limit` 個（預設 200），還有更多時
 * `truncated` 是 true。
 */
export function generateDecisionTableMutants(definition: ValidatedDecisionTable, options?: DecisionTableMutantOptions): DecisionTableMutants {
	const table = compiledTable(definition)
	if (!table)
		return notValidated()
	const read = readOptions(options, table, ['limit'])
	if ('success' in read)
		return read
	const limit = readLimit(read.options)
	if (typeof limit !== 'number')
		return limit
	return { success: true, ...tableMutants(table, limit) }
}

const NUMERIC_LITERALS: ReadonlySet<unknown> = new Set(['integer', 'number', 'decimal'])

function validLiteral(value: unknown): value is DecisionLiteral {
	// 不是物件的值包成物件之後沒有 type，一律不合法。
	const literal = new Object(value) as Record<string, unknown>
	const decimal = typeof literal.value === 'string' && numberRegex.test(literal.value)
	switch (literal.type) {
		case 'boolean': return typeof literal.value === 'boolean'
		case 'enum': return typeof literal.value === 'string'
		case 'money': return isCurrency(literal.currency) && decimal
		default: return NUMERIC_LITERALS.has(literal.type) && decimal
	}
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return new Object(value) === value && !Array.isArray(value)
}

/**
 * 檢查測試向量的寫法：每個向量是 `{ inputs, outputs }`，`inputs` 寫每一個輸入欄、不能有表格沒有的欄，`outputs` 只能寫
 * 表格的輸出、值是字面值。值不在欄的值域裡不是錯誤，只是那個向量在任何表上都不一致。
 */
function readVectors(vectors: unknown, table: DecisionTable): readonly DecisionTableVector[] | { success: false, diagnostics: readonly DecisionDiagnostic[] } {
	const bad = (path: (string | number)[], message: string): { success: false, diagnostics: readonly DecisionDiagnostic[] } => ({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['vectors', ...path], message }] })
	if (!Array.isArray(vectors))
		return bad([], 'Expected an array of test vectors')
	for (const [index, vector] of vectors.entries()) {
		if (!isObject(vector) || Object.keys(vector)
			.some(key => key !== 'inputs' && key !== 'outputs')) {
			return bad([index], 'Expected a test vector with inputs and outputs')
		}
		const { inputs, outputs } = vector
		if (!isObject(inputs))
			return bad([index, 'inputs'], 'Expected an object of input literals')
		const unknownInput = Object.keys(inputs)
			.find(name => !Object.hasOwn(table.inputs, name))
		if (unknownInput !== undefined)
			return bad([index, 'inputs', unknownInput], 'The column is not an input of the table')
		const missing = Object.keys(table.inputs)
			.find(name => !Object.hasOwn(inputs, name))
		if (missing !== undefined)
			return bad([index, 'inputs', missing], 'Missing input column')
		if (!isObject(outputs))
			return bad([index, 'outputs'], 'Expected an object of output literals')
		for (const [name, literal] of Object.entries(outputs)) {
			if (!Object.hasOwn(table.outputs, name))
				return bad([index, 'outputs', name], 'The key is not an output of the table')
			if (!validLiteral(literal))
				return bad([index, 'outputs', name], 'Expected an output literal')
		}
	}
	return vectors as readonly DecisionTableVector[]
}

/**
 * 對測試向量判斷每個 mutant：有一個在原本的表上一致的向量，在 mutant 上不一致，就是 `killed`；沒有的話比較兩張表，
 * 每一組可能的輸入（扣掉 `options.exclude`）結果都相同是 `equivalent`，找到不同的輸入是 `survived` 並附上那組輸入，
 * 比較超過預算是 `unknown`。全部的 mutant 共用一份方塊代數的預算，用完之後還沒抓到的 mutant 都是 `unknown`。向量的
 * 輸入寫法和 `matchDecisionTable` 相同，輸出可以只寫一部分，依數學上的值比較。
 */
export function assessDecisionTableMutants(definition: ValidatedDecisionTable, vectors: readonly DecisionTableVector[], options?: DecisionTableAnalysisOptions & DecisionTableMutantOptions): DecisionTableMutantAssessment {
	const table = compiledTable(definition)
	if (!table)
		return notValidated()
	const read = readOptions(options, table, ['exclude', 'limit'])
	if ('success' in read)
		return read
	const limit = readLimit(read.options)
	if (typeof limit !== 'number')
		return limit
	const checked = readVectors(vectors, table.table)
	if ('success' in checked)
		return checked
	return assessMutants(table, checked, read.exclusions, limit)
}

/**
 * mutant 只改第 r 條規則，所以結果只可能在新舊條件的對稱差裡改變：在那裡（扣掉值域之外）用原本的規則切割、記下每一條
 * 命中的規則，原本的結果看切出來的 label，mutant 的結果把第 r 位反過來。找到第一個結果不同的方塊時回傳見證，沒有時回傳
 * undefined。
 */
function firstDifference(prepared: PreparedTable, possible: readonly Box[], ruleIndex: number, changed: Box | undefined, budget: BoxBudget): DecisionTableMutantVerdict & { verdict: 'survived' } | undefined {
	const original = prepared.rules[ruleIndex]
	const parts: Box[] = []
	if (original)
		parts.push(...(changed ? subtractRegion([original], changed, budget) : [original]))
	if (changed)
		parts.push(...(original ? subtractRegion([changed], original, budget) : [changed]))
	const region = parts.flatMap(part => intersectRegion(possible, part, budget))
	const bit = 1n << BigInt(ruleIndex)
	const outputNames = Object.keys(prepared.table.table.outputs)
	const key = (value: DecisionTableOutcome): string => value.status === 'decided' ? JSON.stringify(outputNames.map(name => literalKey(value.outputs[name]!))) : value.status
	for (const piece of refine(prepared, region, budget, true)) {
		const before = outcome(prepared, decide(prepared, piece.label))
		const after = outcome(prepared, decide(prepared, piece.label ^ bit))
		if (key(before) !== key(after))
			return { verdict: 'survived', witness: { inputs: boxPoint(prepared.columns, piece.box), before, after } }
	}
	return undefined
}

/** 一個向量在原本的表上的結果：命中的規則（照順序的索引）、每一欄的值（數值欄是整數單位）、在原本的表上是否一致。 */
interface VectorMatch {
	readonly matched: readonly number[]
	readonly values: ReadonlyMap<string, TableValue | bigint>
	readonly vector: DecisionTableVector
	readonly consistent: boolean
}

function cellHolds(cell: CompiledCell, value: TableValue | bigint): boolean {
	return 'values' in cell ? cell.values.has(value as TableValue) : value === ABSENT ? cell.absent : cell.ranges.some(range => withinRange(value as bigint, range))
}

/** 向量在原本的表上 match 一次，記下完整的命中規則；不在值域裡（含不可能的組合）的向量在任何 mutant 上都不一致，是 undefined。 */
function vectorMatch(prepared: PreparedTable, vector: DecisionTableVector): VectorMatch | undefined {
	const table = prepared.table
	const result = matchCompiled(table, vector.inputs)
	if (!result.success)
		return undefined
	const index = new Map(table.rules.map((rule, position) => [rule.id, position]))
	const matched = result.matched.map(id => index.get(id)!)
	const values = new Map(Object.entries(vector.inputs)
		.map(([name, input]): [string, TableValue | bigint] => {
			if (isAbsentInput(vector.inputs, name))
				return [name, ABSENT]
			const literal = input as DecisionLiteral
			const numeric = table.numeric.get(name)
			return [name, numeric ? toUnits(literal.value as string, numeric.scale)! : literal.value]
		}))
	return { matched, values, vector, consistent: agrees(prepared, matched, vector) }
}

/** 一組命中的規則在這個向量寫的輸出上一致：決定結果，而且每一個寫出的輸出都相同。 */
function agrees(prepared: PreparedTable, matched: readonly number[], vector: DecisionTableVector): boolean {
	const decision = decideMatched(prepared, matched)
	if (decision.status !== 'decided')
		return false
	const outputs = prepared.table.rules[decision.deciding[0]!]!.outputs
	return Object.entries(vector.outputs)
		.every(([name, expected]) => literalKey(outputs[name]!) === literalKey(expected))
}

/**
 * 判斷 mutant 時，一個向量對第 r 條規則的快取：其他欄是否都成立，以及被改的那一格每個條件是否成立。第一次用到時花
 * 那一條規則的大小，之後每個 mutant 只看被改的那一個條件。
 */
interface RuleCache {
	readonly others: boolean
	readonly holds: readonly boolean[]
	readonly count: number
}

/** `limits` 只給測試調整。 */
export function assessMutants(table: CompiledTable, vectors: readonly DecisionTableVector[], exclusions: readonly CompiledWhen[], limit: number, limits = DEFAULT_TABLE_LIMITS): DecisionTableMutantAssessment {
	const prepared = prepareTable(table, exclusions)
	const budget = new BoxBudget(limits, prepared.columns)
	const { candidates: found, truncated } = limitedCandidates(table, limit)
	let matches: (VectorMatch | undefined)[] | undefined
	const caches = new Map<string, RuleCache>()
	// 原本的表每一格的每個條件編譯後的區間（空的是 undefined），mutant 只換掉其中一個。
	const conditions = new Map<string, readonly (UnitRange | undefined)[]>()
	let possible: Box[] | undefined
	let exhausted = false

	function ruleCache(vectorIndex: number, match: VectorMatch, candidate: Candidate, ranges: readonly (UnitRange | undefined)[]): RuleCache {
		const key = `${vectorIndex}|${candidate.ruleIndex}|${candidate.name}`
		let cache = caches.get(key)
		if (!cache) {
			const rule = table.rules[candidate.ruleIndex]!
			budget.tick(rule.when.size + ranges.length)
			const value = match.values.get(candidate.name)!
			const items = cellItems(candidate)
			const holds = ranges.map((range, position) => value === ABSENT ? isAbsence(items[position]!) && items[position].absent : range !== undefined && withinRange(value as bigint, range))
			cache = {
				others: [...rule.when].every(([name, cell]) => name === candidate.name || cellHolds(cell, match.values.get(name)!)),
				holds,
				count: holds.filter(Boolean).length,
			}
			caches.set(key, cache)
		}
		return cache
	}

	/** 第一個在原本的表上一致、在 mutant 上不一致的向量；每個向量只重新算被改的那一個條件。 */
	function killer(candidate: Candidate, ranges: readonly (UnitRange | undefined)[]): number {
		const rule = candidate.ruleIndex
		for (const [index, match] of matches!.entries()) {
			// 在原本的表上就不一致的向量不能用來抓 mutant。
			if (!match?.consistent)
				continue
			budget.tick(1)
			const cache = ruleCache(index, match, candidate, ranges)
			const others = cache.count - Number(cache.holds[candidate.position])
			const value = match.values.get(candidate.name)!
			const changed = candidate.condition !== undefined && value !== ABSENT && withinRange(value as bigint, candidate.condition)
			const hits = cache.others && (others > 0 || changed)
			// 第 r 條規則命中與否沒變時結果也沒變；變了才用新的命中規則（只差這一條）重新判斷。
			if (hits === match.matched.includes(rule))
				continue
			budget.tick(match.matched.length + 1)
			const matched = hits ? [...match.matched, rule].sort((a, b) => a - b) : match.matched.filter(item => item !== rule)
			if (!agrees(prepared, matched, match.vector))
				return index
		}
		return -1
	}

	/** 原本那一格的每個條件。 */
	function cellItems(candidate: Candidate): readonly DecisionTableCondition[] {
		const cell = table.table.rules[candidate.ruleIndex]!.when![candidate.name]!
		return Array.isArray(cell) ? cell as readonly DecisionTableCondition[] : [cell as DecisionTableCondition]
	}

	/** 原本那一格每個條件編譯後的區間（空的是 undefined）；第一次用到時花那一格的大小。 */
	function cellRanges(candidate: Candidate): readonly (UnitRange | undefined)[] {
		const key = `${candidate.ruleIndex}|${candidate.name}`
		let ranges = conditions.get(key)
		if (!ranges) {
			const items = cellItems(candidate)
			budget.tick(items.length)
			ranges = items.map(item => compileCondition(item, table.table.inputs[candidate.name]!)[0])
			conditions.set(key, ranges)
		}
		return ranges
	}

	/** 在預算內跑 step；預算用完時記下來，之後的 step 都不跑。 */
	function attempt<T>(step: () => T): T | undefined {
		if (exhausted)
			return undefined
		try {
			return step()
		}
		catch (error) {
			if (!(error instanceof BoxLimit))
				throw error
			exhausted = true
			return undefined
		}
	}

	// 先對全部的 mutant 做向量的檢查（便宜），再對沒被抓到的做比較；兩步共用同一份預算。
	const verdicts: (DecisionTableMutantVerdict | undefined)[] = found.map(candidate => attempt(() => {
		// 向量在原本的表上各 match 一次（每個向量算規則數）。
		matches ??= vectors.map((vector) => {
			budget.tick(table.rules.length)
			return vectorMatch(prepared, vector)
		})
		const vector = killer(candidate, cellRanges(candidate))
		return vector >= 0 ? { verdict: 'killed', vector } : undefined
	}))
	const results = found.map((candidate, index) => {
		const { table: _changed, ...mutant } = candidate.mutant
		// 向量的檢查途中用完預算時 exhausted 已經是 true，這裡全部是 unknown：可能有向量抓得到。
		const verdict = verdicts[index] ?? attempt((): DecisionTableMutantVerdict => {
			const ranges = cellRanges(candidate)
			// mutant 的那一格：原本的條件換掉一個；整理成方塊和格子的大小成正比。
			budget.tick(2 * ranges.length)
			const when = new Map(table.rules[candidate.ruleIndex]!.when)
			when.set(candidate.name, { ranges: ranges.map((range, position) => position === candidate.position ? candidate.condition : range)
				.filter((range): range is UnitRange => range !== undefined), absent: cellItems(candidate)
				.some(item => isAbsence(item) && item.absent) })
			possible ??= possibleRegion(prepared, budget)
			return firstDifference(prepared, possible, candidate.ruleIndex, whenBox(prepared.columns, when), budget) ?? { verdict: 'equivalent' }
		}) ?? { verdict: 'unknown' as const }
		return { ...verdict, mutant }
	})
	return { success: true, status: results.some(result => result.verdict === 'unknown') ? 'incomplete' : 'complete', truncated, results }
}
