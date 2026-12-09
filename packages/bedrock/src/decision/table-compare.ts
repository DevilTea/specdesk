import type { ValidatedDecisionTable } from './table'
// 兩張決策表的行為比較：在相同的輸入值域上，列出結果不同的區域（輸出改變、新增或失去覆蓋、矛盾出現或消失、值域改變）。
// 每張表先切成結果相同的方塊，再兩兩取交集，所以結果是完整列出的區域。
import type { Box, Column } from './table-box'
import type { CompiledTable, CompiledWhen } from './table-define'
import type { DecisionTable, DecisionTableAnalysisOptions, DecisionTableComparison, DecisionTableDifference, DecisionTableDifferenceKind, DecisionTableOutcome, DecisionTableType } from './table-types'
import type { DecisionDiagnostic } from './types'
import { compareDecimal } from '../core/lattice'
import { compiledTable } from './table'
import { decider, DEFAULT_TABLE_LIMITS, literalKey, notValidated, outcome, possibleRegion, prepareTable, readOptions, refine } from './table-analysis'
import { BoxBudget, BoxLimit, boxWhen, fullBox, intersectBox, subtractRegion, tableColumns, tidy } from './table-box'

/** 結果相同的一塊。 */
interface OutcomePiece {
	readonly box: Box
	readonly key: string
	readonly outcome: DecisionTableOutcome
}

function outcomeKey(value: DecisionTableOutcome, outputNames: readonly string[]): string {
	return value.status === 'decided' ? JSON.stringify(outputNames.map(name => literalKey(value.outputs[name]!))) : value.status
}

/** 把整個欄的值域切成結果相同的方塊：值域之外的部分和可能的值域裡每一組命中的規則。 */
function outcomePieces(table: CompiledTable, columns: readonly Column[], exclusions: readonly CompiledWhen[], outputNames: readonly string[], budget: BoxBudget): OutcomePiece[] {
	const prepared = prepareTable(table, exclusions, columns)
	const possible = possibleRegion(prepared, budget)
	let outside: Box[] = [fullBox(columns)]
	for (const box of possible)
		outside = subtractRegion(outside, box, budget)
	const decision = decider(prepared)
	const pieces: OutcomePiece[] = outside.map(box => ({ box, key: 'outside', outcome: { status: 'outside' } }))
	for (const piece of refine(prepared, possible, budget)) {
		const value = outcome(prepared, decision(piece.label))
		pieces.push({ box: piece.box, key: outcomeKey(value, outputNames), outcome: value })
	}
	return pieces
}

function differenceKind(before: DecisionTableOutcome['status'], after: DecisionTableOutcome['status']): DecisionTableDifferenceKind {
	const answered = (status: DecisionTableOutcome['status']): boolean => status === 'decided' || status === 'contradiction'
	if (answered(before) !== answered(after))
		return answered(after) ? 'coverage-gained' : 'coverage-lost'
	if (!answered(before))
		return 'domain-changed'
	if (before === after)
		return 'output-changed'
	return after === 'contradiction' ? 'contradiction-added' : 'contradiction-removed'
}

function sameBound(a: string | undefined, b: string | undefined): boolean {
	return a === undefined || b === undefined ? a === b : compareDecimal(a, b) === 0
}

/** 兩個欄的型別描述同一個值域：數值的種類、格點、幣別和範圍相同，enum 的值的集合相同（順序可以不同）。 */
function sameType(a: DecisionTableType, b: DecisionTableType): boolean {
	if (a.type !== b.type)
		return false
	if (a.type === 'enum') {
		const values = new Set(a.values)
		return a.values.length === (b as typeof a).values.length && (b as typeof a).values.every(value => values.has(value))
	}
	if (a.type === 'boolean')
		return true
	const other = b as typeof a
	return (a.type === 'integer' || (a.scale === (other as typeof a & { scale: number }).scale && (a.type !== 'money' || a.currency === (other as typeof a).currency)))
		&& sameBound(a.min, other.min) && sameBound(a.max, other.max)
}

function failure(code: DecisionDiagnostic['code'], path: DecisionDiagnostic['path'], message: string): DecisionTableComparison {
	return { success: false, diagnostics: [{ code, severity: 'error', path, message }] }
}

/** 結果不同的一組方塊和兩邊的結果。 */
export interface DifferenceGroup {
	readonly before: DecisionTableOutcome
	readonly after: DecisionTableOutcome
	readonly boxes: Box[]
}

export interface ComparedTables {
	readonly status: 'complete' | 'incomplete'
	readonly budget: BoxBudget
	readonly columns: readonly Column[]
	readonly groups: readonly DifferenceGroup[]
}

/** 比較兩張編譯好的表；輸入欄的值域和輸出的名稱要相同（呼叫端已經檢查）。`limits` 只給測試調整。 */
export function compareTables(before: CompiledTable, after: CompiledTable, exclusions: readonly CompiledWhen[], limits = DEFAULT_TABLE_LIMITS): DecisionTableComparison {
	const { status, budget, columns, groups } = differenceGroups(before, after, exclusions, limits)
	const differences: DecisionTableDifference[] = groups.map(group => ({
		kind: differenceKind(group.before.status, group.after.status),
		before: group.before,
		after: group.after,
		// 超過預算之後不再合併方塊（合併也要花預算）。
		region: tidy(group.boxes, budget)
			.map(box => boxWhen(columns, box)),
	}))
	return { success: true, status, boxes: budget.peak, differences }
}

/** 結果不同的方塊，依兩邊的結果分組，照找到的順序。 */
export function differenceGroups(before: CompiledTable, after: CompiledTable, exclusions: readonly CompiledWhen[], limits = DEFAULT_TABLE_LIMITS): ComparedTables {
	// 兩張表都用 before 的欄：enum 的值的順序可以不同，位元遮罩照 before 的順序。
	const columns = tableColumns(before)
	const outputNames = Object.keys(before.table.outputs)
	const budget = new BoxBudget(limits)
	const groups = new Map<string, DifferenceGroup>()
	let status: 'complete' | 'incomplete' = 'complete'
	try {
		const left = outcomePieces(before, columns, exclusions, outputNames, budget)
		const right = outcomePieces(after, columns, exclusions, outputNames, budget)
		let held = 0
		for (const a of left) {
			for (const b of right) {
				if (a.key === b.key)
					continue
				const box = intersectBox(a.box, b.box, budget)
				if (!box)
					continue
				budget.hold(++held)
				const key = JSON.stringify([a.key, b.key])
				const group = groups.get(key)
				if (group)
					group.boxes.push(box)
				else
					groups.set(key, { before: a.outcome, after: b.outcome, boxes: [box] })
			}
		}
	}
	catch (error) {
		if (!(error instanceof BoxLimit))
			throw error
		status = 'incomplete'
	}
	return { status, budget, columns, groups: [...groups.values()] }
}

/** 兩張表能不能比較：輸入欄的名稱和值域相同、輸出的名稱相同。 */
export function comparable(before: DecisionTable, after: DecisionTable): DecisionTableComparison | undefined {
	const inputs = Object.keys(before.inputs)
	if (inputs.length !== Object.keys(after.inputs).length || inputs.some(name => !Object.hasOwn(after.inputs, name) || !sameType(before.inputs[name]!, after.inputs[name]!)))
		return failure('COMPARISON_INPUT_DOMAIN', ['inputs'], 'Compared decision tables need the same input columns and domains')
	const outputs = Object.keys(before.outputs)
	if (outputs.length !== Object.keys(after.outputs).length || outputs.some(name => !Object.hasOwn(after.outputs, name)))
		return failure('COMPARISON_OUTPUT_DOMAIN', ['outputs'], 'Compared decision tables need the same output names')
	return undefined
}

/**
 * 比較兩張決策表的行為：在相同的輸入值域上（`options.exclude` 從兩邊一起排除），列出結果不同的區域和兩邊的結果。
 * 兩張表的輸入欄要同名、值域相同，輸出要同名；輸出的值依數學上的值比較。`complete` 而且 `differences` 是空的才表示
 * 兩張表在每一組可能的輸入上結果都相同。
 */
export function compareDecisionTables(before: ValidatedDecisionTable, after: ValidatedDecisionTable, options?: DecisionTableAnalysisOptions): DecisionTableComparison {
	const left = compiledTable(before)
	const right = compiledTable(after)
	if (!left || !right)
		return notValidated()
	const problem = comparable(left.table, right.table)
	if (problem)
		return problem
	const read = readOptions(options, left, ['exclude'])
	if ('success' in read)
		return read
	return compareTables(left, right, read.exclusions)
}
