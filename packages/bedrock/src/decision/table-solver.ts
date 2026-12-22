import type { Formula, Term } from './solver-types'
// 方塊代數超過預算時的後援（D312、D326）：把「有沒有缺口」「有沒有矛盾」寫成 decision 既有 solver 的
// formula，找得到時附一組見證。solver 只在格點上找值（D326 第 5 點），和方塊代數的語意相同。語意見
// docs/decision/table-analysis.md 的「狀態」。
import type { Box, Column, NumericSet, OptionalSet } from './table-box'
import type { CompiledTable } from './table-define'
import type { DecisionTableExistence, DecisionTableInput } from './table-types'
import type { DecisionLiteral, DecisionScalarDomain } from './types'
import { canonicalDecimal, fromUnits } from '../core/lattice'
import { and, not, or } from './lowering'
import { solve } from './solver'
import { maskIndexes, rangesOf, sameCell } from './table-box'
import { ABSENT } from './table-define'

/** 一張表在 solver 上的寫法：欄是變數，規則和排除的區域是方塊（永遠不成立的是 undefined）。 */
export interface SolverTable {
	readonly table: CompiledTable
	readonly columns: readonly Column[]
	readonly rules: readonly (Box | undefined)[]
	/** 不可能的組合和額外排除的區域。 */
	readonly outside: readonly (Box | undefined)[]
}

function variable(column: Column): DecisionScalarDomain {
	const type = column.type
	switch (type.type) {
		case 'boolean': return { type: 'boolean' }
		case 'enum': return { type: 'enum', values: type.values }
		case 'integer': return { type: 'integer' }
		case 'decimal': return { type: 'decimal', scale: type.scale }
		case 'money': return { type: 'money', currency: type.currency, scale: type.scale }
	}
}

function constant(column: Column, units: bigint): DecisionLiteral {
	const value = canonicalDecimal(fromUnits(units, (column as { scale: number }).scale))
	// solver 的數值理論只看常數的值；變數的值域另外帶格點和幣別。
	return { type: 'number', value }
}

const GIVEN: DecisionLiteral = { type: 'boolean', value: true }

/** 一欄的條件；`given` 是 `optional` 的欄「有值」的變數（D498 (1)），沒有值時那一欄自己的變數不影響結果。 */
function cellFormula(column: Column, term: Term, cell: Box[number], given: Term | undefined): Formula {
	if (sameCell(cell, column.full))
		return true
	if (!given)
		return valueFormula(column, term, cell)
	const has: Formula = { op: 'eq', left: given, right: GIVEN }
	const absent = column.kind === 'finite' ? ((cell as bigint) & (1n << BigInt(column.values.length - 1))) !== 0n : (cell as OptionalSet).absent
	return or(...(absent ? [not(has)] : []), and(has, valueFormula(column, term, cell)))
}

/** 有值的部分成立的條件。 */
function valueFormula(column: Column, term: Term, cell: Box[number]): Formula {
	if (column.kind === 'finite') {
		const values = maskIndexes(cell as bigint)
			.map(index => column.values[index]!)
			.filter(value => value !== ABSENT)
		if (column.type.type === 'enum')
			return values.length > 0 && { op: 'member', term, values: values as string[] }
		return or(...values.map((value): Formula => ({ op: 'eq', left: term, right: { type: 'boolean', value: value as boolean } })))
	}
	return or(...rangesOf(cell as NumericSet | OptionalSet)
		.map(range => and(
			range.min === undefined ? true : { op: 'lte', left: constant(column, range.min), right: term },
			range.max === undefined ? true : { op: 'lte', left: term, right: constant(column, range.max) },
		)))
}

function boxFormula(columns: readonly Column[], box: Box | undefined): Formula {
	if (!box)
		return false
	const given = givenTerms(columns)
	return and(...columns.map((column, index) => cellFormula(column, { variable: index }, box[index]!, given.get(index))))
}

/** 每個 `optional` 的欄「有值」的變數，排在全部的欄後面。 */
function givenTerms(columns: readonly Column[]): ReadonlyMap<number, Term> {
	const terms = new Map<number, Term>()
	for (const [index, column] of columns.entries()) {
		if (column.type.optional)
			terms.set(index, { variable: columns.length + terms.size })
	}
	return terms
}

/** 至少兩組成立：∨_g (G_g ∧ ∨_{h>g} G_h)。後面的聯集共用同一個物件，formula 的大小和組數成正比。 */
function atLeastTwo(groups: readonly Formula[]): Formula {
	let later: Formula = false
	const parts: Formula[] = []
	for (let index = groups.length - 1; index >= 0; index--) {
		parts.push(and(groups[index]!, later))
		later = or(groups[index]!, later)
	}
	return or(...parts)
}

/** 依輸出分組：同一組的規則輸出相同。 */
function groups(formulas: readonly Formula[], keys: readonly string[]): Formula[] {
	const byKey = new Map<string, Formula[]>()
	for (const [index, formula] of formulas.entries()) {
		const list = byKey.get(keys[index]!)
		if (list)
			list.push(formula)
		else
			byKey.set(keys[index]!, [formula])
	}
	return [...byKey.values()].map(list => or(...list))
}

function answer(source: SolverTable, formula: Formula, maxWork: number): DecisionTableExistence {
	const given = givenTerms(source.columns)
	const result = solve({ variables: [...source.columns.map(variable), ...[...given.values()].map((): DecisionScalarDomain => ({ type: 'boolean' }))], formula }, maxWork)
	if (result.status === 'unknown')
		return { exists: 'unknown' }
	if (result.status === 'unsat')
		return { exists: false }
	const value = (index: number): DecisionTableInput => {
		const term = given.get(index) as { variable: number } | undefined
		return term && result.witness[term.variable]!.value === false ? ABSENT : result.witness[index]!
	}
	return { exists: true, witness: Object.fromEntries(source.columns.map((column, index) => [column.name, value(index)])) }
}

/** 數值欄的範圍。方塊裡整欄的欄寫成 true，所以範圍要另外寫。 */
function rangeFormula(column: Column, term: Term): Formula {
	if (column.kind === 'finite')
		return true
	const { min, max } = column.range
	return and(
		min === undefined ? true : { op: 'lte', left: constant(column, min), right: term },
		max === undefined ? true : { op: 'lte', left: term, right: constant(column, max) },
	)
}

/** 可能的值域：數值欄在範圍裡，不在任何排除的方塊裡。 */
function possible(source: SolverTable): Formula {
	const { columns } = source
	return and(
		...columns.map((column, index) => rangeFormula(column, { variable: index })),
		...source.outside.map(box => not(boxFormula(columns, box))),
	)
}

/** 有沒有缺口：可能的輸入裡沒有任何規則命中。 */
export function solveGap(source: SolverTable, maxWork: number): DecisionTableExistence {
	return answer(source, and(possible(source), ...source.rules.map(box => not(boxFormula(source.columns, box)))), maxWork)
}

/**
 * 有沒有矛盾：命中的 deny 規則有兩種輸出，或沒有 deny 規則命中而其他規則有兩種輸出；unique 沒有 deny 規則，所以就是命中的
 * 規則有兩種輸出。first 沒有矛盾。
 */
export function solveContradiction(source: SolverTable, maxWork: number): DecisionTableExistence {
	const { table, columns } = source
	if (table.table.hitPolicy === 'first')
		return { exists: false }
	const formulas = source.rules.map(box => boxFormula(columns, box))
	const keys = table.rules.map(rule => rule.outputKey)
	const denying = table.rules.map(rule => rule.denies)
	const pick = (wanted: boolean): [Formula[], string[]] => [formulas.filter((_, index) => denying[index] === wanted), keys.filter((_, index) => denying[index] === wanted)]
	const [denyFormulas, denyKeys] = pick(true)
	const [otherFormulas, otherKeys] = pick(false)
	return answer(source, and(possible(source), or(
		atLeastTwo(groups(denyFormulas, denyKeys)),
		and(not(or(...denyFormulas)), atLeastTwo(groups(otherFormulas, otherKeys))),
	)), maxWork)
}
