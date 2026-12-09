import type { ValidatedDecisionTable } from './table'
// 決策表的 mutant（11 §6〔推得：D345〕）：一次只改一處數值儲存格，端點往下或往上一個格點、開閉互換；對一組測試向量
// 判斷每個 mutant 有沒有被抓到。至少有一個向量在原本的表上一致、在 mutant 上不一致就算抓到；比較證明每個可能的輸入
// 結果都不變的 mutant 是等價的，不算存活。
import type { CompiledWhen } from './table-define'
import type { DecisionTable, DecisionTableAnalysisOptions, DecisionTableBound, DecisionTableCondition, DecisionTableInterval, DecisionTableMutant, DecisionTableMutantAssessment, DecisionTableMutantOptions, DecisionTableMutants, DecisionTableMutantVerdict, DecisionTableVector } from './table-types'
import type { DecisionDiagnostic, DecisionLiteral } from './types'
import { numberPattern } from '../core/decimal'
import { canonicalDecimal, compareDecimal, fromUnits, toUnits } from '../core/lattice'
import { isCurrency } from '../core/scalar'
import { compiledTable, defineDecisionTable, matchDecisionTable } from './table'
import { DEFAULT_TABLE_LIMITS, notValidated, readOptions } from './table-analysis'
import { boxPoint } from './table-box'
import { differenceGroups } from './table-compare'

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

/** 一個條件的每一種改法：單一的值往下、往上一格；區間的每一邊往下、往上一格和開閉互換。 */
function changes(condition: DecisionTableCondition, scale: number, path: readonly (string | number)[]): Change[] {
	// 數值欄的條件是十進位字串或區間（define 已經檢查）。
	if (typeof condition === 'string') {
		return (['decrease', 'increase'] as const).map((change) => {
			const after = shift(condition, scale, change === 'decrease' ? -1n : 1n)
			return { path, change, before: { bound: 'value', value: condition }, after: { bound: 'value', value: after }, condition: after }
		})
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

/** 照規則、欄、聯集裡的條件的順序列出全部的 mutant。 */
export function tableMutants(table: DecisionTable): DecisionTableMutant[] {
	const mutants: DecisionTableMutant[] = []
	for (const [ruleIndex, rule] of table.rules.entries()) {
		for (const [name, cell] of Object.entries(rule.when ?? {})) {
			const type = table.inputs[name]!
			if (type.type !== 'integer' && type.type !== 'decimal' && type.type !== 'money')
				continue
			const scale = type.type === 'integer' ? 0 : type.scale
			const items = Array.isArray(cell) ? cell as readonly DecisionTableCondition[] : [cell as DecisionTableCondition]
			for (const [position, condition] of items.entries()) {
				const path = ['rules', ruleIndex, 'when', name, ...(Array.isArray(cell) ? [position] : [])]
				for (const item of changes(condition, scale, path)) {
					const replaced = Array.isArray(cell) ? items.map((other, index) => index === position ? item.condition : other) : item.condition
					const rules = table.rules.map((other, index) => index === ruleIndex ? { ...other, when: { ...other.when, [name]: replaced } } : other)
					mutants.push({ rule: rule.id, path: item.path, change: item.change, before: item.before, after: item.after, table: { ...table, rules } })
				}
			}
		}
	}
	return mutants
}

function readLimit(options: Readonly<Record<string, unknown>>): number | { success: false, diagnostics: readonly DecisionDiagnostic[] } {
	if (!Object.hasOwn(options, 'limit'))
		return DEFAULT_MUTANT_LIMIT
	const limit = options.limit
	return Number.isSafeInteger(limit) && (limit as number) >= 0 ? limit as number : { success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['limit'], message: 'Expected a non-negative safe integer' }] }
}

/**
 * 產生決策表的 mutant：每個 mutant 只改一處數值儲存格（規則的條件；不可能的組合不改），端點往下或往上一個格點，或
 * 開閉互換；改了之後下界大於上界的不產生。最多 `options.limit` 個（預設 200），還有更多時 `truncated` 是 true。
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
	const all = tableMutants(table.table)
	return { success: true, mutants: all.slice(0, limit), truncated: all.length > limit }
}

function validLiteral(value: unknown): value is DecisionLiteral {
	if (typeof value !== 'object' || value === null)
		return false
	const literal = value as Record<string, unknown>
	switch (literal.type) {
		case 'boolean': return typeof literal.value === 'boolean'
		case 'enum': return typeof literal.value === 'string'
		case 'integer':
		case 'number':
		case 'decimal': return typeof literal.value === 'string' && numberRegex.test(literal.value)
		case 'money': return isCurrency(literal.currency) && typeof literal.value === 'string' && numberRegex.test(literal.value)
		default: return false
	}
}

/** 輸出依數學上的值比較：integer、number、decimal 之間比較數值，money 另外比幣別。 */
function sameOutput(actual: DecisionLiteral, expected: DecisionLiteral): boolean {
	const numeric = (literal: DecisionLiteral): boolean => literal.type === 'integer' || literal.type === 'number' || literal.type === 'decimal'
	if (numeric(actual) || numeric(expected))
		return numeric(actual) && numeric(expected) && compareDecimal(actual.value as string, expected.value as string) === 0
	if (actual.type === 'money' || expected.type === 'money')
		return actual.type === 'money' && expected.type === 'money' && actual.currency === expected.currency && compareDecimal(actual.value, expected.value) === 0
	return actual.type === expected.type && actual.value === expected.value
}

/** 向量在表上一致：match 決定結果，而且向量寫的每一個輸出都相同。 */
function consistent(definition: ValidatedDecisionTable, vector: DecisionTableVector): boolean {
	const result = matchDecisionTable(definition, vector.inputs)
	return result.success && result.status === 'decided' && Object.entries(vector.outputs)
		.every(([name, expected]) => Object.hasOwn(result.outputs, name) && sameOutput(result.outputs[name]!, expected))
}

function readVectors(vectors: unknown): readonly DecisionTableVector[] | { success: false, diagnostics: readonly DecisionDiagnostic[] } {
	const bad = (path: (string | number)[], message: string): { success: false, diagnostics: readonly DecisionDiagnostic[] } => ({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['vectors', ...path], message }] })
	if (!Array.isArray(vectors))
		return bad([], 'Expected an array of test vectors')
	for (const [index, vector] of vectors.entries()) {
		const record = vector as Record<string, unknown>
		if (typeof vector !== 'object' || vector === null || Array.isArray(vector) || Object.keys(record)
			.some(key => key !== 'inputs' && key !== 'outputs')) {
			return bad([index], 'Expected a test vector with inputs and outputs')
		}
		const outputs = record.outputs
		if (typeof outputs !== 'object' || outputs === null || Array.isArray(outputs))
			return bad([index, 'outputs'], 'Expected an object of output literals')
		const invalid = Object.entries(outputs)
			.find(([, literal]) => !validLiteral(literal))
		if (invalid)
			return bad([index, 'outputs', invalid[0]], 'Expected an output literal')
	}
	return vectors as readonly DecisionTableVector[]
}

/**
 * 對測試向量判斷每個 mutant：有一個在原本的表上一致的向量，在 mutant 上不一致，就是 `killed`；沒有的話比較兩張表，
 * 每一組可能的輸入（扣掉 `options.exclude`）結果都相同是 `equivalent`，找到不同的輸入是 `survived` 並附上那組輸入，
 * 比較超過預算是 `unknown`。向量的輸入寫法和 `matchDecisionTable` 相同，輸出可以只寫一部分，依數學上的值比較。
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
	const checked = readVectors(vectors)
	if ('success' in checked)
		return checked
	return assessMutants(definition, checked, read.exclusions, limit)
}

/** `limits` 只給測試調整。 */
export function assessMutants(definition: ValidatedDecisionTable, vectors: readonly DecisionTableVector[], exclusions: readonly CompiledWhen[], limit: number, limits = DEFAULT_TABLE_LIMITS): DecisionTableMutantAssessment {
	const table = compiledTable(definition)!
	const before = vectors.map(vector => consistent(definition, vector))
	const all = tableMutants(table.table)
	const results = all.slice(0, limit)
		.map(({ table: changed, ...mutant }) => {
			const defined = defineDecisionTable(changed)
			// mutant 只改數值的端點，下界大於上界的已經排除，所以一定 define 得過。
			const handle = (defined as Extract<typeof defined, { valid: true }>).data
			const vector = vectors.findIndex((item, index) => before[index] && !consistent(handle, item))
			let verdict: DecisionTableMutantVerdict
			if (vector >= 0) {
				verdict = { verdict: 'killed', vector }
			}
			else {
				// 超過預算時已經找到的差異仍然證明不等價。
				const comparison = differenceGroups(table, compiledTable(handle)!, exclusions, limits)
				const difference = comparison.groups[0]
				if (difference)
					verdict = { verdict: 'survived', witness: { inputs: boxPoint(comparison.columns, difference.boxes[0]!), before: difference.before, after: difference.after } }
				else
					verdict = { verdict: comparison.status === 'complete' ? 'equivalent' : 'unknown' }
			}
			return { ...verdict, mutant }
		})
	return { success: true, status: results.some(result => result.verdict === 'unknown') ? 'incomplete' : 'complete', truncated: all.length > limit, results }
}
