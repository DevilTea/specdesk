import { compileUncertainExpressionEvaluation, UNKNOWN_VALUE, type ExpressionUncertainEvaluation, type ExpressionUncertainInputs } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import { isUuidV7 } from '../../../domain/uuid-v7'
import { cellConditions, compareDecimals, isDecimalString, type StoredCell, type StoredCondition, type StoredDecisionTable, type StoredRule, type StoredValue, type StoredWhen } from '../decision-table'
import { compiledName } from '../decision-table-compile'
import { definitionGraph } from '../definition-graph'
import { closureOf, compileDefinitions, type Closure } from '../expression-compile'
import { worldOutputs, type ExpressionWorld, type WorldDecisionTable } from '../expression-world'
import { decidingOperations, operationColumnOf, rowOperations } from '../operation-table'
import { readNoun, readState, type View } from './moment'
import { tableColumns } from './reads'
import { columnSamples, mayFallInGap, type Pending } from './table-gap'

/** 是、否、不知道（包括求不出值的，17 §1.5）。 */
export type Truth = boolean | 'unknown'

/**
 * 決策表對一個時刻的回答（17 §1.5〔共識：D555、D570 (3)〕）。`decided` 是選到的那一列寫的輸出（輸出的 ID → 值）；其他的沒有答案，`rows` 是適用的列，每一列寫的都可能是答案。
 *
 * - `contradiction`：好幾列都對得上，寫的不同。
 * - `gap`：沒有一列對得上，或落在宣告不可能的組合裡。`mayGap` 是有不知道的格子，補成某些值會這樣（D574 (1)）；表寫滿的不會。
 * - `unknown`：看到不知道的格子。
 */
export type TableAnswer =
	| Readonly<{ status: 'decided'; then: StoredRule['then'] }>
	| Readonly<{ status: 'contradiction' | 'gap' | 'unknown'; mayGap: boolean; rows: readonly StoredRule[] }>

export type Evaluator = Readonly<{
	predicate: (id: string, view: View) => Truth
	/** 編譯過的定義的輸入：`closure` 讀到的名詞、決策表的輸出和 Lifecycle 的狀態。 */
	inputs: (closure: Closure, view: View) => ExpressionUncertainInputs
	/** 一張表的回答。`operation` 是呼叫的操作：只看適用它的列。 */
	table: (table: WorldDecisionTable, view: View, operation?: string) => TableAnswer
}>

/** 對很多個時刻重複求值；編譯的結果（和讀過的值）跟著它留著，走完就丟。`tableView` 是決策表的欄看到的時刻：看值試得夠不夠時，把只試了幾個的換成不知道。 */
export function createEvaluator(world: ExpressionWorld, tableView: (view: View) => View = view => view): Evaluator {
	const compiled = new Map<string, ((view: View) => ExpressionUncertainEvaluation) | undefined>()
	/** 算到一半的決策表的輸出：繞圈的是 B 級的錯，不往下算。 */
	const open = new Set<string>()
	/** 決策表、操作和知道的那幾欄的值 → 補成某些值會不會落在缺口；同一種情形走狀態時會問很多次。 */
	const gaps = new Map<string, boolean>()

	/** 一個公式或 Predicate 的值：純量的輸入的寫法，沒有值是 null，不知道和求不出的是 `UNKNOWN_VALUE`。 */
	const definition = (id: string, view: View): unknown => {
		if (!compiled.has(id)) {
			const closure = closureOf(world, [id])
			const { result } = closure.problems.length > 0 ? { result: undefined } : compileDefinitions(world, closure)
			const name = compiledName(id)
			const run = result?.valid ? compileUncertainExpressionEvaluation(result.data, { ...(world.definition(id)?.kind === 'predicate' ? { predicates: [name], formulas: [] } : { formulas: [name], predicates: [] }), remember: true }) : undefined
			compiled.set(id, run && (view => run(inputs(closure, view))))
		}
		const found = compiled.get(id)?.(view)
		const item = found?.success ? Object.values(found.predicates)[0] ?? Object.values(found.formulas)[0] : undefined
		if (item?.status !== 'value') return UNKNOWN_VALUE
		const { value } = item
		return typeof value === 'boolean' ? value : value.type === 'absent' ? null : 'value' in value ? value.value : UNKNOWN_VALUE
	}
	const output = (id: string, view: View): unknown => {
		const table = worldOutputs(world).get(id)?.table
		if (!table || open.has(id)) return UNKNOWN_VALUE
		open.add(id)
		const answer = tableAnswer(table, view)
		open.delete(id)
		const value = answer.status === 'decided' ? answer.then[id] : undefined
		return value === undefined ? UNKNOWN_VALUE : inputOf(value)
	}
	/** 公式和 Predicate 算出的，編譯時已經換成定義；指到決策表輸出的（D468）在這裡算。 */
	const nounValue = (noun: string, view: View): unknown => {
		const computed = view.given.has(noun) ? undefined : definitionGraph(world).computed(noun)
		return computed?.kind === 'output' ? output(computed.target, view) : readNoun(world, view, noun)
	}
	const inputs = (closure: Closure, view: View): ExpressionUncertainInputs => Object.fromEntries([
		...[...closure.nouns].filter(noun => !closure.typeOnly.has(noun)).map(noun => [compiledName(noun), nounValue(noun, view)]),
		...[...closure.outputs].map(id => [compiledName(id), output(id, view)]),
		...[...closure.states.values()].map(state => [state.name, readState(world, view, state)]),
	]) as ExpressionUncertainInputs

	const columnValue = (source: Readonly<Record<string, unknown>>, view: View): unknown => {
		if (typeof source.noun === 'string') {
			const computed = view.given.has(source.noun) ? undefined : definitionGraph(world).computed(source.noun)
			return computed === undefined ? readNoun(world, view, source.noun) : computed.kind === 'output' ? output(computed.target, view) : definition(computed.target, view)
		}
		if (typeof source.output === 'string') return output(source.output, view)
		if (typeof source.lifecycleId === 'string') return readState(world, view, source as Readonly<{ lifecycleId: string; member?: readonly string[] }>)
		const target = source.formula ?? source.predicate
		return typeof target === 'string' ? definition(target, view) : UNKNOWN_VALUE
	}
	const tableAnswer = (holder: WorldDecisionTable, seen: View, operation?: string): TableAnswer => {
		const view = tableView(seen)
		const table = holder.table as unknown as StoredDecisionTable
		const operations = operationColumnOf(table)
		const deciding = decidingOperations(world.rule(holder.rule)?.data.anchors)
		const applies = ({ when }: Readonly<{ when?: StoredWhen }>) => operation === undefined || rowOperations(when, operations, deciding).includes(operation)
		const values = new Map<string, unknown>()
		/** 照欄的順序看，前面的對不上時後面不看。 */
		const matches = (when: StoredWhen = {}): Truth => {
			for (const { id, source } of tableColumns(holder)) {
				if (!Object.hasOwn(when, id) || (id === operations && operation !== undefined)) continue
				if (!values.has(id)) values.set(id, columnValue(source, view))
				const found = cellHolds(when[id]!, values.get(id))
				if (found !== true) return found
			}
			return true
		}
		const rows = table.rules.filter(applies)
		const outside = (table.infeasible ?? []).filter(applies).map(item => matches(item.when))
		const found = rows.map(row => matches(row.when))
		const matched = rows.filter((_, index) => found[index] === true)
		/** 每一欄都看：前面的格子不知道時，後面已經對不上的也要算。 */
		const mayGap = (): boolean => {
			if (outside.includes(true)) return true
			if (matched.length > 0 && !outside.includes('unknown')) return false
			const sources = new Map(tableColumns(holder).filter(({ id }) => id !== operations || operation === undefined).map(({ id, source }) => [id, source]))
			for (const [id, source] of sources) if (!values.has(id)) values.set(id, columnValue(source, view))
			const key = JSON.stringify([holder.id, operation, [...sources.keys()].map(id => values.get(id))])
			const known = gaps.get(key)
			if (known !== undefined) return known
			const pending = (when: StoredWhen = {}, unclear: boolean): readonly Pending[] => {
				const cells = Object.entries(when).filter(([id]) => sources.has(id))
				const settled = cells.filter(([id]) => values.get(id) !== UNKNOWN_VALUE).map(([id, cell]) => cellHolds(cell, values.get(id)))
				return settled.every(item => item === true || (item === 'unknown' && unclear)) ? [new Map(cells.filter(([id]) => values.get(id) === UNKNOWN_VALUE))] : []
			}
			const beyond = (table.infeasible ?? []).filter(applies)
			const samples = new Map<string, readonly unknown[] | undefined>()
			const answer = mayFallInGap(rows.flatMap(row => pending(row.when, false)), beyond.flatMap(item => pending(item.when, true)), (id) => {
				if (!samples.has(id)) samples.set(id, columnSamples(world, sources.get(id)!, [...rows, ...beyond].flatMap(({ when }) => when?.[id] ?? [])))
				return samples.get(id)
			}, cellHolds)
			gaps.set(key, answer)
			return answer
		}
		if ([...outside, ...found].includes('unknown')) return { status: 'unknown', mayGap: mayGap(), rows }
		if (matched.length === 0 || outside.includes(true)) return { status: 'gap', mayGap: true, rows }
		const denying = matched.filter(row => table.deny && table.deny.values.some(value => sameStored(value, row.then[table.deny!.output])))
		const chosen = table.hitPolicy === 'first' ? matched.slice(0, 1) : table.hitPolicy === 'deny-overrides' && denying.length > 0 ? denying : matched
		const [first] = chosen
		return chosen.every(row => Object.entries(first!.then).every(([id, value]) => sameStored(value, row.then[id]))) ? { status: 'decided', then: first!.then } : { status: 'contradiction', mayGap: false, rows }
	}
	return {
		predicate: (id, view) => {
			const value = definition(id, view)
			return typeof value === 'boolean' ? value : 'unknown'
		},
		inputs,
		table: tableAnswer,
	}
}

/** 存放的值換成輸入的寫法：enum 的值和狀態用 ID 衍生的名稱。 */
export const inputOf = (value: StoredValue): unknown => typeof value === 'string' && isUuidV7(value) ? compiledName(value) : value

const sameStored = (left: StoredValue, right: StoredValue | undefined): boolean => left === right || (isDecimalString(left) && isDecimalString(right) && compareDecimals(left, right) === 0)

/** 一格對不對得上。拿沒有的值去比（不是問有沒有值）是不知道（17 §1.5 的表）。 */
function cellHolds(cell: StoredCell, value: unknown): Truth {
	if (value === UNKNOWN_VALUE) return 'unknown'
	const found = cellConditions(cell).map(condition => conditionHolds(condition, value))
	return found.includes(true) || (found.includes('unknown') ? 'unknown' : false)
}

function conditionHolds(condition: StoredCondition, value: unknown): Truth {
	if (isRecord(condition) && 'absent' in condition) return condition.absent === (value === null)
	if (value === null) return 'unknown'
	if (!isRecord(condition)) return typeof condition === 'string' && isDecimalString(condition) ? isDecimalString(value) && compareDecimals(value, condition) === 0 : inputOf(condition as StoredValue) === value
	if (!isDecimalString(value)) return 'unknown'
	return Object.entries(condition).every(([bound, end]) => {
		const order = compareDecimals(value, String(end))
		return bound === 'gt' ? order > 0 : bound === 'gte' ? order >= 0 : bound === 'lt' ? order < 0 : order <= 0
	})
}
