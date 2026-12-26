import type { ValidatedDecisionTable } from './table'
// 兩張決策表的行為比較：在相同的輸入值域上，列出結果不同的區域（輸出改變、新增或失去覆蓋、矛盾出現或消失、值域改變）。
// 每張表先切成結果相同的方塊、依結果分組，再只拿結果不同的兩組取交集，所以結果是完整列出的區域。
import type { Box, Column } from './table-box'
import type { CompiledTable, CompiledWhen } from './table-define'
import type { DecisionTable, DecisionTableAnalysisOptions, DecisionTableComparison, DecisionTableDifference, DecisionTableDifferenceKind, DecisionTableInputType, DecisionTableOutcome } from './table-types'
import type { DecisionDiagnostic } from './types'
import { canonicalDecimal } from '../core/lattice'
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
	const pieces: OutcomePiece[] = outside.map((box) => {
		const value: DecisionTableOutcome = { status: 'outside' }
		return { box, key: outcomeKey(value, outputNames), outcome: value }
	})
	for (const piece of refine(prepared, possible, budget)) {
		const value = outcome(prepared, decision(piece.label))
		pieces.push({ box: piece.box, key: outcomeKey(value, outputNames), outcome: value })
	}
	return pieces
}

/** 依結果分組，每一組合併方塊（預算用完時照原樣）。 */
function byOutcome(pieces: readonly OutcomePiece[], budget: BoxBudget): Map<string, { outcome: DecisionTableOutcome, boxes: Box[] }> {
	const groups = new Map<string, { outcome: DecisionTableOutcome, boxes: Box[] }>()
	for (const piece of pieces) {
		const group = groups.get(piece.key)
		if (group)
			group.boxes.push(piece.box)
		else
			groups.set(piece.key, { outcome: piece.outcome, boxes: [piece.box] })
	}
	for (const group of groups.values())
		group.boxes = tidy(group.boxes, budget)
	return groups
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

/** 兩個欄的型別描述同一個值域：數值的種類、格點、幣別和範圍相同，enum 的值的集合相同（順序可以不同），可不可以沒有值也相同。 */
function sameType(a: DecisionTableInputType, b: DecisionTableInputType): boolean {
	return typeKey(a) === typeKey(b)
}

/** 型別描述的值域：enum 的值排序之後的集合；數值的種類、scale、幣別和範圍的正規形式。 */
function typeKey(type: DecisionTableInputType): string {
	const optional = type.optional ? ['optional'] : []
	if (type.type === 'enum')
		return JSON.stringify(['enum', [...type.values].sort(), ...optional])
	const fields = type as Partial<Record<'scale' | 'currency' | 'min' | 'max', string | number>>
	const bound = (value: string | number | undefined): string | null => value === undefined ? null : canonicalDecimal(value as string)
	return JSON.stringify([type.type, fields.scale ?? null, fields.currency ?? null, bound(fields.min), bound(fields.max), ...optional])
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

/** 結果不同的方塊，依兩邊的結果分組：照之前的表的結果出現的順序，再照之後的表的。 */
export function differenceGroups(before: CompiledTable, after: CompiledTable, exclusions: readonly CompiledWhen[], limits = DEFAULT_TABLE_LIMITS): ComparedTables {
	// 兩張表都用 before 的欄：enum 的值的順序可以不同，位元遮罩照 before 的順序。
	const columns = tableColumns(before)
	const outputNames = Object.keys(before.table.outputs)
	const budget = new BoxBudget(limits, columns)
	const groups: DifferenceGroup[] = []
	let status: 'complete' | 'incomplete' = 'complete'
	try {
		const left = byOutcome(outcomePieces(before, columns, exclusions, outputNames, budget), budget)
		const right = byOutcome(outcomePieces(after, columns, exclusions, outputNames, budget), budget)
		let held = 0
		// 結果相同的兩組不用比；只有結果不同的兩組才逐一取交集，每一次交集都計入預算。
		for (const [leftKey, a] of left) {
			for (const [rightKey, b] of right) {
				if (leftKey === rightKey)
					continue
				const boxes: Box[] = []
				for (const x of a.boxes) {
					for (const y of b.boxes) {
						const box = intersectBox(x, y, budget)
						if (box) {
							budget.hold(++held)
							boxes.push(box)
						}
					}
				}
				if (boxes.length)
					groups.push({ before: a.outcome, after: b.outcome, boxes })
			}
		}
	}
	catch (error) {
		if (!(error instanceof BoxLimit))
			throw error
		status = 'incomplete'
	}
	return { status, budget, columns, groups }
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
