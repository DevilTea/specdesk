import type { InspectionLimit } from './shape'
import type { ValidatedDecisionTable } from './table'
// 決策表的分析（D326 第 2 點，11 §8）：缺口、重疊、矛盾、到不了和不會生效的規則、每條規則和每個輸出值的區域，用方塊
// 代數精確計算，結果是完整列出的區域，不列舉組合。方塊數或計算量超過預算時，缺口和矛盾改用 solver 判斷並附見證；
// solver 也超過預算時回報不完整，已經算完的區域照列（11 §8〔推得：D312、D326〕）。語意見 docs/decision/table-analysis.md。
import type { Box, BoxLimits, Column } from './table-box'
import type { CompiledTable, CompiledWhen } from './table-define'
import type { DecisionTableAnalysis, DecisionTableAnalysisOptions, DecisionTableExistence, DecisionTableOutcome, DecisionTableOutputRegion, DecisionTableRegion, DecisionTableRuleGroup } from './table-types'
import type { DecisionDiagnostic, DecisionLiteral } from './types'
import { canonicalDecimal } from '../core/lattice'
import { InvalidJson, snapshotJson } from './shape'
import { compiledTable } from './table'
import { BoxBudget, BoxLimit, boxPoint, boxWhen, fullBox, intersectRegion, maskIndexes, splitBox, subtractRegion, tableColumns, tidy, whenBox } from './table-box'
import { compileExclusions } from './table-define'
import { solveContradiction, solveGap } from './table-solver'

/**
 * 預設的預算（實作細節，數值依 docs/decision/table-analysis.md 的量測決定）：方塊代數的工作集最多 100,000 個方塊、
 * 計算量最多 20,000,000 單位（每個方塊的每一欄算一單位）；solver 的每個問題最多 2,000,000 單位（和 solver 的預設相同）。
 */
export const DEFAULT_TABLE_LIMITS: TableLimits = { maxBoxes: 100_000, maxWork: 20_000_000, maxSolverWork: 2_000_000 }

export interface TableLimits extends BoxLimits {
	readonly maxSolverWork: number
}

/** 一張表寫成方塊：欄、規則的方塊、不可能的組合和排除的區域的方塊（永遠不成立的是 undefined）。 */
export interface PreparedTable {
	readonly table: CompiledTable
	readonly columns: readonly Column[]
	readonly rules: readonly (Box | undefined)[]
	readonly outside: readonly (Box | undefined)[]
	/** deny-overrides 的 deny 規則（第 i 位是第 i 條規則）。 */
	readonly denyMask: bigint
}

export function prepareTable(table: CompiledTable, exclusions: readonly CompiledWhen[], columns: readonly Column[] = tableColumns(table)): PreparedTable {
	return {
		table,
		columns,
		rules: table.rules.map(rule => whenBox(columns, rule.when)),
		outside: [...table.infeasible.map(entry => entry.when), ...exclusions].map(when => whenBox(columns, when)),
		denyMask: table.rules.reduce((mask, rule, index) => rule.denies ? mask | (1n << BigInt(index)) : mask, 0n),
	}
}

/** 可能的值域：整個欄的值域減掉每個不可能的組合和排除的區域。 */
export function possibleRegion(prepared: PreparedTable, budget: BoxBudget): Box[] {
	let region: Box[] = [fullBox(prepared.columns)]
	for (const box of prepared.outside) {
		if (box)
			region = subtractRegion(region, box, budget)
	}
	return tidy(region, budget)
}

/** 分割後的一塊：`label` 是命中的規則（第 i 位是第 i 條規則）。first 下除非要求完整，只記到第一條命中的規則。 */
export interface Piece {
	readonly box: Box
	readonly label: bigint
}

/**
 * 依規則逐一切割可能的值域，每一塊命中的規則都相同。first 下已經有規則命中的塊不再切割：後面的規則不影響結果。
 * `full` 時 first 也記下每一條命中的規則（mutant 的比較要知道後面的規則）。
 */
export function refine(prepared: PreparedTable, possible: readonly Box[], budget: BoxBudget, full = false): Piece[] {
	const first = !full && prepared.table.table.hitPolicy === 'first'
	let pieces: Piece[] = possible.map(box => ({ box, label: 0n }))
	for (const [index, rule] of prepared.rules.entries()) {
		if (!rule)
			continue
		const bit = 1n << BigInt(index)
		const next: Piece[] = []
		for (const piece of pieces) {
			if (first && piece.label) {
				next.push(piece)
				continue
			}
			const { inside, outside } = splitBox(piece.box, rule, budget)
			if (inside)
				next.push({ box: inside, label: piece.label | bit })
			for (const box of outside)
				next.push({ box, label: piece.label })
		}
		budget.hold(next.length)
		pieces = next
	}
	return pieces
}

/** 一組命中的規則依 hit policy 的結果：決定結果的那組規則（照順序的索引）和狀態。 */
export interface Decision {
	readonly deciding: readonly number[]
	readonly status: 'gap' | 'decided' | 'contradiction'
}

/** 依 hit policy 從命中的規則選出決定結果的那組規則（docs/decision/table-format.md 的「hit policy 和 match 的結果」）。 */
export function decide(prepared: PreparedTable, label: bigint): Decision {
	// first 取最低的一位（第一條命中的規則）；只有 deny-overrides 的表有 deny 規則（denyMask 不是 0）。
	return withStatus(prepared, maskIndexes(prepared.table.table.hitPolicy === 'first' ? label & -label : label & prepared.denyMask || label))
}

/** 同一個判斷，命中的規則寫成照順序的索引（mutant 判斷向量時只差一條規則，不必組成位元遮罩）。 */
export function decideMatched(prepared: PreparedTable, matched: readonly number[]): Decision {
	const rules = prepared.table.rules
	if (prepared.table.table.hitPolicy === 'first')
		return withStatus(prepared, matched.slice(0, 1))
	const denying = matched.filter(index => rules[index]!.denies)
	return withStatus(prepared, denying.length ? denying : matched)
}

function withStatus(prepared: PreparedTable, deciding: readonly number[]): Decision {
	const rules = prepared.table.rules
	if (!deciding.length)
		return { deciding, status: 'gap' }
	const key = rules[deciding[0]!]!.outputKey
	return { deciding, status: deciding.every(index => rules[index]!.outputKey === key) ? 'decided' : 'contradiction' }
}

/** 一組命中的規則的結果，寫成公開的形狀。 */
export function outcome(prepared: PreparedTable, decision: Decision): DecisionTableOutcome {
	return decision.status === 'decided' ? { status: 'decided', outputs: prepared.table.rules[decision.deciding[0]!]!.outputs } : { status: decision.status }
}

/** 依命中的規則記住結果：很多塊的命中規則相同。 */
export function decider(prepared: PreparedTable): (label: bigint) => Decision {
	const cache = new Map<bigint, Decision>()
	return (label) => {
		let found = cache.get(label)
		if (!found) {
			found = decide(prepared, label)
			cache.set(label, found)
		}
		return found
	}
}

/**
 * 輸出值的比較用的 key：boolean、enum 比種類和值；數值依數學上的值，integer、number、decimal 之間可以比較，money 另外比幣別。
 */
export function literalKey(literal: DecisionLiteral): string {
	if (literal.type === 'boolean' || literal.type === 'enum')
		return JSON.stringify([literal.type, literal.value])
	return JSON.stringify([literal.type === 'money' ? literal.currency : '', canonicalDecimal(literal.value)])
}

function region(columns: readonly Column[], boxes: readonly Box[], budget: BoxBudget): DecisionTableRegion {
	return tidy(boxes, budget)
		.map(box => boxWhen(columns, box))
}

function existence(columns: readonly Column[], boxes: readonly Box[] | undefined): DecisionTableExistence {
	return boxes?.length ? { exists: true, witness: boxPoint(columns, boxes[0]!) } : { exists: false }
}

/** 一組索引的順序：第一個不同的索引小的在前，前面都相同時短的在前。 */
export function groupOrder(a: readonly number[], b: readonly number[]): number {
	for (let index = 0; index < Math.min(a.length, b.length); index++) {
		if (a[index] !== b[index])
			return a[index]! - b[index]!
	}
	return a.length - b.length
}

function complete(prepared: PreparedTable, possible: readonly Box[], matches: readonly Box[][], pieces: readonly Piece[], budget: BoxBudget): DecisionTableAnalysis {
	const { columns, table } = prepared
	const decision = decider(prepared)
	const gaps: Box[] = []
	const decides: Box[][] = table.rules.map(() => [])
	const groups = new Map<bigint, { deciding: readonly number[], kind: 'overlap' | 'contradiction', boxes: Box[] }>()
	const outputNames = Object.keys(table.table.outputs)
	// 每個輸出的值照規則裡第一次出現的順序編號；輸出名稱 → 值的集合（編號用逗號連接）→ 值和區域。
	const order = new Map(outputNames.map(name => [name, new Map<string, { position: number, value: DecisionLiteral }>()]))
	for (const rule of table.rules) {
		for (const name of outputNames) {
			const values = order.get(name)!
			const key = literalKey(rule.outputs[name]!)
			if (!values.has(key))
				values.set(key, { position: values.size, value: rule.outputs[name]! })
		}
	}
	const outputs = new Map(outputNames.map(name => [name, new Map<string, { positions: readonly number[], values: readonly DecisionLiteral[], boxes: Box[] }>()]))
	for (const piece of pieces) {
		const { deciding, status } = decision(piece.label)
		if (status === 'gap') {
			gaps.push(piece.box)
			continue
		}
		for (const index of deciding)
			decides[index]!.push(piece.box)
		if (deciding.length > 1 && (status === 'contradiction' || table.table.hitPolicy === 'unique')) {
			const key = deciding.reduce((mask, index) => mask | (1n << BigInt(index)), 0n)
			const group = groups.get(key)
			if (group)
				group.boxes.push(piece.box)
			else
				groups.set(key, { deciding, kind: status === 'contradiction' ? 'contradiction' : 'overlap', boxes: [piece.box] })
		}
		// 輸出值的區域只看那個輸出：依決定結果的那組規則在這個輸出上給出的值的集合分組。
		for (const name of outputNames) {
			const values = order.get(name)!
			const found = [...new Set(deciding.map(index => values.get(literalKey(table.rules[index]!.outputs[name]!))!))]
				.sort((a, b) => a.position - b.position)
			const key = found.map(entry => entry.position)
				.join(',')
			const entries = outputs.get(name)!
			const entry = entries.get(key)
			if (entry)
				entry.boxes.push(piece.box)
			else
				entries.set(key, { positions: found.map(item => item.position), values: found.map(item => item.value), boxes: [piece.box] })
		}
	}
	const sorted = [...groups.values()].sort((a, b) => groupOrder(a.deciding, b.deciding))
	const listed = (kind: 'overlap' | 'contradiction'): DecisionTableRuleGroup[] => sorted.filter(group => group.kind === kind)
		.map(group => ({ rules: group.deciding.map(index => table.rules[index]!.id), region: region(columns, group.boxes, budget) }))
	const contradictions = listed('contradiction')
	return {
		success: true,
		status: 'complete',
		boxes: budget.peak,
		gap: existence(columns, gaps),
		contradiction: existence(columns, sorted.find(group => group.kind === 'contradiction')?.boxes),
		possible: region(columns, possible, budget),
		rules: table.rules.map((rule, index) => ({ id: rule.id, matches: region(columns, matches[index]!, budget), decides: region(columns, decides[index]!, budget) })),
		unreachable: table.rules.filter((_, index) => !matches[index]!.length)
			.map(rule => rule.id),
		gaps: region(columns, gaps, budget),
		overlaps: listed('overlap'),
		contradictions,
		ineffective: table.rules.filter((_, index) => matches[index]!.length && !decides[index]!.length)
			.map(rule => rule.id),
		outputs: Object.fromEntries(outputNames.map(name => [name, [...outputs.get(name)!.values()]
			.sort((a, b) => groupOrder(a.positions, b.positions))
			.map((entry): DecisionTableOutputRegion => ({ values: entry.values, region: region(columns, entry.boxes, budget) }))])),
	}
}

/** 分析一張編譯好的表。`limits` 只給測試調整。 */
export function analyzeTable(table: CompiledTable, exclusions: readonly CompiledWhen[], limits: TableLimits = DEFAULT_TABLE_LIMITS): DecisionTableAnalysis {
	const prepared = prepareTable(table, exclusions)
	const { columns } = prepared
	const budget = new BoxBudget(limits, columns)
	let possible: Box[] | undefined
	let matches: Box[][] | undefined
	try {
		possible = possibleRegion(prepared, budget)
		matches = prepared.rules.map(rule => rule ? intersectRegion(possible!, rule, budget) : [])
		return complete(prepared, possible, matches, refine(prepared, possible, budget), budget)
	}
	catch (error) {
		if (!(error instanceof BoxLimit))
			throw error
	}
	const gap = solveGap(prepared, limits.maxSolverWork)
	const contradiction = solveContradiction(prepared, limits.maxSolverWork)
	// 已經算完的區域照列；計算量用完時合併不了，照原樣列出（tidy）。
	const list = (boxes: readonly Box[]): DecisionTableRegion => region(columns, boxes, budget)
	return {
		success: true,
		status: gap.exists === 'unknown' || contradiction.exists === 'unknown' ? 'incomplete' : 'fallback',
		boxes: budget.peak,
		gap,
		contradiction,
		...(possible ? { possible: list(possible) } : {}),
		...(matches
			? {
					rules: table.rules.map((rule, index) => ({ id: rule.id, matches: list(matches![index]!) })),
					unreachable: table.rules.filter((_, index) => !matches![index]!.length)
						.map(rule => rule.id),
				}
			: {}),
	}
}

function failure(code: DecisionDiagnostic['code'], path: DecisionDiagnostic['path'], message: string): { success: false, diagnostics: readonly DecisionDiagnostic[] } {
	return { success: false, diagnostics: [{ code, severity: 'error', path, message }] }
}

/** 選項的 JSON 快照和檢查：只接受 `allowed` 裡的欄位；`exclude` 照 `when` 的寫法檢查並編譯。 */
export function readOptions(options: unknown, table: CompiledTable, allowed: readonly string[]): { options: Readonly<Record<string, unknown>>, exclusions: readonly CompiledWhen[] } | { success: false, diagnostics: readonly DecisionDiagnostic[] } {
	let snapshot: unknown
	try {
		snapshot = options === undefined ? {} : snapshotJson(options)
	}
	catch (error) {
		const problem = error as InspectionLimit | InvalidJson
		return failure(problem instanceof InvalidJson ? 'QUERY_INVALID' : 'INSPECTION_LIMIT', problem instanceof InvalidJson ? problem.path : [], problem.message)
	}
	if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
		return failure('QUERY_INVALID', [], 'Expected an options object')
	const record = snapshot as Readonly<Record<string, unknown>>
	const unexpected = Object.keys(record)
		.find(key => !allowed.includes(key))
	if (unexpected !== undefined)
		return failure('QUERY_INVALID', [unexpected], 'Unexpected option')
	if (!Object.hasOwn(record, 'exclude'))
		return { options: record, exclusions: [] }
	const compiled = compileExclusions(record.exclude, table.table.inputs)
	if ('limit' in compiled)
		return failure('INSPECTION_LIMIT', ['exclude'], compiled.limit)
	if ('diagnostics' in compiled)
		return { success: false, diagnostics: compiled.diagnostics }
	return { options: record, exclusions: compiled.regions }
}

export function notValidated(): { success: false, diagnostics: readonly DecisionDiagnostic[] } {
	return failure('DEFINITION_NOT_VALIDATED', [], 'Analysis requires a validated decision table')
}

/**
 * 分析決策表：缺口、重疊、矛盾、到不了和不會生效的規則、每條規則和每個輸出值的區域，都在可能的值域上（欄的值域減掉
 * 不可能的組合和 `options.exclude`）。區域是互不相交的方塊、完整列出。結果的形狀見 docs/decision/table-analysis.md。
 */
export function analyzeDecisionTable(definition: ValidatedDecisionTable, options?: DecisionTableAnalysisOptions): DecisionTableAnalysis {
	const table = compiledTable(definition)
	if (!table)
		return notValidated()
	const read = readOptions(options, table, ['exclude'])
	if ('success' in read)
		return read
	return analyzeTable(table, read.exclusions)
}
