// 決策表的 define 和 match（D326 第 1、3 點）。define 只檢查表格本身，有缺口、矛盾的表照樣得到 handle（D241）；match 對一組
// 輸入回傳命中的規則、依 hit policy 決定的狀態和輸出。語意見 docs/decision/table-format.md。
import type { DeepReadonly } from '../core/types'
import type { InspectionLimit } from './shape'
import type { CompiledCell, CompiledRule, CompiledTable, CompiledWhen } from './table-define'
import type { DecisionTable, DecisionTableMatchResult } from './table-types'
import type { DecisionDiagnostic, DecisionDiagnosticCode, DecisionLiteral, DecisionScalarDomain } from './types'
import { toUnits } from '../core/lattice'
import { checkInputs } from './runtime-values'
import { InvalidJson, snapshotJson } from './shape'
import { ABSENT, compileTable, withinRange } from './table-define'

/** `bedrock/decision` 接受的格式（First Match 的決策圖和決策表）的版本（D366）。物件本身不帶版本。 */
export const DECISION_FORMAT_VERSION = 2

declare const validatedBrand: unique symbol
/** define 檢查過的決策表；只能由 `defineDecisionTable` 產生。 */
export interface ValidatedDecisionTable {
	readonly [validatedBrand]: true
	readonly table: DeepReadonly<DecisionTable>
}
export type DefineDecisionTableResult
	= | { valid: true, status: 'valid', data: ValidatedDecisionTable, diagnostics: readonly DecisionDiagnostic[] }
		| { valid: false, status: 'invalid' | 'unverified', diagnostics: readonly DecisionDiagnostic[] }

const handles = new WeakMap<ValidatedDecisionTable, CompiledTable>()

/** define 編譯好的表；不是 define 產生的 handle 時是 undefined（給分析、比較和 mutant 用，不公開）。 */
export function compiledTable(definition: ValidatedDecisionTable): CompiledTable | undefined {
	return handles.get(definition)
}

function diagnostic(code: DecisionDiagnosticCode, path: DecisionDiagnostic['path'], message: string): DecisionDiagnostic {
	return { code, severity: 'error', path, message }
}

/**
 * 檢查決策表的格式並取得 handle。表格本身不一致（形狀、型別、儲存格或輸出的值、引用不存在的欄或輸出、重複的 ID）時是
 * `invalid`；資料太大、檢查的工作量用完時是 `unverified`。缺口、重疊和矛盾不影響 define 的結果。
 */
export function defineDecisionTable(input: unknown): DefineDecisionTableResult {
	let copy: unknown
	try {
		copy = snapshotJson(input)
	}
	catch (error) {
		if (error instanceof InvalidJson)
			return { valid: false, status: 'invalid', diagnostics: [diagnostic('JSON_INVALID', error.path, error.message)] }
		return { valid: false, status: 'unverified', diagnostics: [diagnostic('INSPECTION_LIMIT', [], (error as InspectionLimit).message)] }
	}
	const result = compileTable(copy)
	if ('limit' in result)
		return { valid: false, status: 'unverified', diagnostics: [diagnostic('INSPECTION_LIMIT', [], result.limit)] }
	if ('diagnostics' in result)
		return { valid: false, status: 'invalid', diagnostics: result.diagnostics }
	const data = Object.freeze({ table: result.table.table }) as ValidatedDecisionTable
	handles.set(data, result.table)
	return { valid: true, status: 'valid', data, diagnostics: [] }
}

/** 一格的條件在一個值上成不成立；`value` 沒有值時是 undefined。 */
function holds(cell: CompiledCell, value: DecisionLiteral | undefined, units: bigint | undefined): boolean {
	if ('values' in cell)
		return cell.values.has(value ? value.value : ABSENT)
	if (!value)
		return cell.absent
	return cell.ranges.some(range => withinRange(units!, range))
}

function matches(when: CompiledWhen, inputs: Readonly<Record<string, DecisionLiteral>>, units: ReadonlyMap<string, bigint>): boolean {
	for (const [name, cell] of when) {
		if (!holds(cell, inputs[name], units.get(name)))
			return false
	}
	return true
}

/** 依 hit policy 決定結果的那組規則（docs/decision/table-format.md 的「hit policy 和 match 的結果」）。 */
function decidingRules(table: CompiledTable, matched: readonly CompiledRule[]): readonly CompiledRule[] {
	switch (table.table.hitPolicy) {
		case 'first':
			return matched.slice(0, 1)
		case 'deny-overrides': {
			const denying = matched.filter(rule => rule.denies)
			return denying.length ? denying : matched
		}
		default:
			return matched
	}
}

/**
 * 對一組輸入求決策表的結果。輸入的寫法和 `evaluateDecision` 相同（`{ type, value }` 的字面值），每一欄都要有值、值要在欄的
 * 型別和範圍裡，也不能落在宣告的不可能的組合裡（值域之外，D371），否則回傳 `INPUT_DOMAIN`。`optional` 的欄沒有值時寫
 * `{ absent: true }`，照樣要寫出來。
 */
export function matchDecisionTable(definition: ValidatedDecisionTable, inputs: unknown): DecisionTableMatchResult {
	const table = handles.get(definition)
	if (!table)
		return { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Matching requires a validated decision table')] }
	return matchCompiled(table, inputs)
}

/** 這一欄的輸入是 `{ absent: true }`。 */
export function isAbsentInput(inputs: unknown, name: string): boolean {
	const value = typeof inputs === 'object' && inputs !== null && Object.hasOwn(inputs, name) ? (inputs as Record<string, unknown>)[name] : undefined
	return typeof value === 'object' && value !== null && Object.keys(value).length === 1 && (value as { absent?: unknown }).absent === true
}

/** 對編譯好的表求結果（mutant 的判斷直接用改過一條規則的編譯結果，不重新 define）。 */
export function matchCompiled(table: CompiledTable, inputs: unknown): DecisionTableMatchResult {
	let snapshot: unknown
	try {
		snapshot = snapshotJson(inputs)
	}
	catch (error) {
		const failure = error as InspectionLimit | InvalidJson
		return { success: false, diagnostics: [diagnostic(failure instanceof InvalidJson ? 'INPUT_INVALID' : 'INPUT_INSPECTION_LIMIT', ['inputs', ...(failure instanceof InvalidJson ? failure.path : [])], failure.message)] }
	}
	// 沒有值的欄（D498 (1)）先拿開，其餘照原本的規則檢查。
	const absent = new Set(Object.entries(table.table.inputs)
		.filter(([name, type]) => type.optional && isAbsentInput(snapshot, name))
		.map(([name]) => name))
	const given = <T>(entries: Readonly<Record<string, T>>): Readonly<Record<string, T>> => absent.size === 0
		? entries
		: Object.fromEntries(Object.entries(entries)
				.filter(([name]) => !absent.has(name)))
	const checked = checkInputs(absent.size === 0 ? snapshot : given(snapshot as Readonly<Record<string, unknown>>), given(table.table.inputs) as Readonly<Record<string, DecisionScalarDomain>>)
	if ('violation' in checked)
		return { success: false, diagnostics: [diagnostic('INPUT_DOMAIN', ['inputs', ...checked.violation.path], checked.violation.message)] }
	const units = new Map<string, bigint>()
	for (const [name, { scale, range }] of table.numeric) {
		if (absent.has(name))
			continue
		const value = toUnits(checked.inputs[name]!.value as string, scale)!
		if (!withinRange(value, range))
			return { success: false, diagnostics: [diagnostic('INPUT_DOMAIN', ['inputs', name], 'Input is outside the declared range')] }
		units.set(name, value)
	}
	// 落在不可能的組合裡的輸入在值域之外，和超出範圍一樣不依規則回答（D371）。
	const infeasible = table.infeasible.flatMap((entry, index) => matches(entry.when, checked.inputs, units) ? [{ id: entry.id, index }] : [])
	if (infeasible.length) {
		return { success: false, diagnostics: [{
			code: 'INPUT_DOMAIN',
			severity: 'error',
			path: ['inputs'],
			message: 'Input falls in a declared infeasible combination',
			related: infeasible.map(entry => ['infeasible', entry.index]),
			details: { infeasible: infeasible.map(entry => entry.id) },
		}] }
	}
	const matched = table.rules.filter(rule => matches(rule.when, checked.inputs, units))
	const deciding = decidingRules(table, matched)
	const common = {
		success: true,
		matched: matched.map(rule => rule.id),
		deciding: deciding.map(rule => rule.id),
	} as const
	if (!deciding.length)
		return { ...common, status: 'gap' }
	if (deciding.some(rule => rule.outputKey !== deciding[0]!.outputKey))
		return { ...common, status: 'contradiction' }
	return { ...common, status: 'decided', outputs: deciding[0]!.outputs }
}
