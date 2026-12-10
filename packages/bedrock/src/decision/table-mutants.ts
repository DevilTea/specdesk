import type { ValidatedDecisionTable } from './table'
// 決策表的 mutant（11 §6〔推得：D345〕）：一次只改一處數值儲存格，端點往下或往上一個格點、開閉互換；對一組測試向量
// 判斷每個 mutant 有沒有被抓到。至少有一個向量在原本的表上一致、在 mutant 上不一致就算抓到；比較證明每個可能的輸入
// 結果都不變的 mutant 是等價的，不算存活。
import type { PreparedTable } from './table-analysis'
import type { Box, Column, NumericSet } from './table-box'
import type { CompiledTable, CompiledWhen } from './table-define'
import type { DecisionTable, DecisionTableAnalysisOptions, DecisionTableBound, DecisionTableCell, DecisionTableCondition, DecisionTableInterval, DecisionTableMutant, DecisionTableMutantAssessment, DecisionTableMutantOptions, DecisionTableMutants, DecisionTableMutantVerdict, DecisionTableOutcome, DecisionTableVector } from './table-types'
import type { DecisionDiagnostic, DecisionLiteral } from './types'
import { numberPattern } from '../core/decimal'
import { canonicalDecimal, compareDecimal, fromUnits, toUnits } from '../core/lattice'
import { isCurrency } from '../core/scalar'
import { compiledTable, matchCompiled } from './table'
import { decide, DEFAULT_TABLE_LIMITS, literalKey, notValidated, outcome, possibleRegion, prepareTable, readOptions, refine } from './table-analysis'
import { BoxBudget, BoxLimit, boxPoint, intersectRegion, subtractRegion, tableColumns, whenBox } from './table-box'
import { compileWhen } from './table-define'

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

/** 改過的條件在格點上、欄的範圍裡涵蓋的值，寫成 key：語意相同的 mutant 有相同的 key。 */
function cellKey(table: CompiledTable, columns: readonly Column[], name: string, cell: DecisionTableCell): string {
	const box = whenBox(columns, compileWhen({ [name]: cell }, table.table.inputs))
	const ranges = box?.[columns.findIndex(column => column.name === name)] as NumericSet | undefined
	return JSON.stringify((ranges ?? []).map(range => [String(range.min), String(range.max)]))
}

/**
 * 照規則、欄、聯集裡的條件的順序產生 mutant（只改規則的儲存格，不改不可能的組合，D372）。在格點上 `gt v` 和
 * `gte v+格點` 相同，所以開閉互換常和某個 ±格點的 mutant 一樣：同一條規則、同一欄改完之後涵蓋的值（格點上、欄的範圍裡）
 * 相同的 mutant 只留第一個；和原本的儲存格相同的（例如單一的值是欄的 `min` 時往下的那一個）不產生。
 */
function* candidates(compiled: CompiledTable): Generator<DecisionTableMutant> {
	const table = compiled.table
	const columns = tableColumns(compiled)
	const seen = new Set<string>()
	for (const [ruleIndex, rule] of table.rules.entries()) {
		for (const [name, cell] of Object.entries(rule.when ?? {})) {
			const type = table.inputs[name]!
			if (type.type === 'boolean' || type.type === 'enum')
				continue
			const scale = type.type === 'integer' ? 0 : type.scale
			const items = Array.isArray(cell) ? cell as readonly DecisionTableCondition[] : [cell as DecisionTableCondition]
			// 和原本的儲存格涵蓋的值相同的改法不改變任何可能的輸入。
			seen.add(`${ruleIndex}|${name}|${cellKey(compiled, columns, name, cell)}`)
			for (const [position, condition] of items.entries()) {
				const path = ['rules', ruleIndex, 'when', name, ...(Array.isArray(cell) ? [position] : [])]
				for (const item of changes(condition, scale, path)) {
					const replaced = Array.isArray(cell) ? items.map((other, index) => index === position ? item.condition : other) : item.condition
					const key = `${ruleIndex}|${name}|${cellKey(compiled, columns, name, replaced)}`
					if (seen.has(key))
						continue
					seen.add(key)
					const rules = table.rules.map((other, index) => index === ruleIndex ? { ...other, when: { ...other.when, [name]: replaced } } : other)
					yield { rule: rule.id, path: item.path, change: item.change, before: item.before, after: item.after, table: { ...table, rules } }
				}
			}
		}
	}
}

/** 最多 `limit` 個 mutant；只產生到知道還有沒有更多為止，很大的表不會先產生全部。 */
export function tableMutants(compiled: CompiledTable, limit: number): { mutants: DecisionTableMutant[], truncated: boolean } {
	const mutants: DecisionTableMutant[] = []
	for (const mutant of candidates(compiled)) {
		if (mutants.length === limit)
			return { mutants, truncated: true }
		mutants.push(mutant)
	}
	return { mutants, truncated: false }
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

/** 向量在表上一致：match 決定結果，而且向量寫的每一個輸出都相同。 */
function consistent(table: CompiledTable, vector: DecisionTableVector): boolean {
	const result = matchCompiled(table, vector.inputs)
	return result.success && result.status === 'decided' && Object.entries(vector.outputs)
		.every(([name, expected]) => literalKey(result.outputs[name]!) === literalKey(expected))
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

/** `limits` 只給測試調整。 */
export function assessMutants(table: CompiledTable, vectors: readonly DecisionTableVector[], exclusions: readonly CompiledWhen[], limit: number, limits = DEFAULT_TABLE_LIMITS): DecisionTableMutantAssessment {
	const prepared = prepareTable(table, exclusions)
	const budget = new BoxBudget(limits, prepared.columns)
	const before = vectors.map(vector => consistent(table, vector))
	const { mutants, truncated } = tableMutants(table, limit)
	let possible: Box[] | undefined
	let exhausted = false
	const results = mutants
		.map(({ table: changed, ...mutant }) => {
			// mutant 只改一條規則的條件：直接換掉那條規則編譯後的條件，不重新 define 整張表。
			const ruleIndex = mutant.path[1] as number
			const when = compileWhen(changed.rules[ruleIndex]!.when, table.table.inputs)
			const compiled: CompiledTable = { ...table, rules: table.rules.map((rule, index) => index === ruleIndex ? { ...rule, when } : rule) }
			const vector = vectors.findIndex((item, index) => before[index] && !consistent(compiled, item))
			let verdict: DecisionTableMutantVerdict = { verdict: 'unknown' }
			if (vector >= 0) {
				verdict = { verdict: 'killed', vector }
			}
			else if (!exhausted) {
				try {
					possible ??= possibleRegion(prepared, budget)
					verdict = firstDifference(prepared, possible, ruleIndex, whenBox(prepared.columns, when), budget) ?? { verdict: 'equivalent' }
				}
				catch (error) {
					if (!(error instanceof BoxLimit))
						throw error
					exhausted = true
				}
			}
			return { ...verdict, mutant }
		})
	return { success: true, status: results.some(result => result.verdict === 'unknown') ? 'incomplete' : 'complete', truncated, results }
}
