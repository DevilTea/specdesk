import type { DecisionTable, DecisionTableCell, DecisionTableCondition, DecisionTableInputs, DecisionTableInputType, DecisionTableRegion, DecisionTableType, DecisionTableValue, DecisionTableWhen } from 'bedrock/decision'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord } from '../../domain/validation'
import { compareDecimals, isDecimalString, NO_VALUE, type StoredCell, type StoredCondition, type StoredDecisionTable, type StoredInput, type StoredValue, type StoredWhen, type ValueType } from './decision-table'
import { lifecycleCompiledName, lifecycleElementIdOfName } from './lifecycle-elements'

/**
 * 決策表的編譯器（W-03e；11 §8「編譯器都放在 specdesk」〔推得：D325、D343、D344〕、「編譯名稱照 D337 用 ID 衍生的名稱」〔推得：D337、D343〕）：
 * SpecDesk 的決策表格式（`decision-table.ts`）加上解析好的欄和輸出的型別 → 完全具體的 `bedrock/decision` 決策表，以及把 bedrock 的
 * 結果（區域、見證、輸出的值）換回存放格式的寫法（欄 ID、enum 值和狀態的 ID）。
 *
 * - **名稱**：欄、輸出、規則、不可能的組合、enum 值、Lifecycle 的狀態一律用元素 ID 衍生的名稱（`x` 加上 ID 去掉連字號），所以任意改
 *   `key`（表、輸出、規則、名詞、公式、Predicate、Lifecycle 元素的 `key` 和 enum 的 `value`）不改變編譯結果和任何分析結果；bedrock 回傳的
 *   名稱去掉 `x` 就是 ID。
 * - **型別內嵌**：名詞欄是名詞的純量型別，公式欄是公式宣告的型別，Predicate 欄是 boolean，Lifecycle 欄是以狀態 ID 衍生名稱為值的 enum；
 *   數值型別的 `min`、`max` 照抄，沒寫的一邊延伸到無限大；可以不給的來源是 `optional` 的欄（D498 (1)）。單位不進 bedrock（11 §8〔推得：D359〕）：每一欄只和自己比較，值就是來源型別的值。
 * - **理由、guard、`key`、`title` 不進 bedrock**（D344 第 4 點）。guard 由 specdesk 用 bedrock 回傳的輸出值區域判斷（`decision-table-check.ts`）。
 */

/** 一個欄或輸出的 ID 和看得到的型別。 */
export type TypedElement = Readonly<{ id: string; type: ValueType }>

/** ID 衍生的名稱。 */
export const compiledName = lifecycleCompiledName

/** 欄或輸出看得到的型別換成 bedrock 的型別（操作的結果的合成也用，`operation-composition.ts`）。 */
export function bedrockType(type: ValueType): DecisionTableInputType {
	const given = bedrockGiven(type)
	return 'optional' in type && type.optional ? { ...given, optional: true } : given
}

/** 不看 `optional` 的部分（輸出一定有值）。 */
function bedrockGiven(type: ValueType): DecisionTableType {
	switch (type.type) {
		case 'boolean':
			return { type: 'boolean' }
		case 'enum':
			return { type: 'enum', values: type.values.map(item => compiledName(item.id)) }
		case 'states':
			return { type: 'enum', values: type.states.map(compiledName) }
		default: {
			const range = { ...(type.min === undefined ? {} : { min: type.min }), ...(type.max === undefined ? {} : { max: type.max }) }
			if (type.type === 'integer') return { type: 'integer', ...range }
			if (type.type === 'decimal') return { type: 'decimal', scale: type.scale ?? 0, ...range }
			return { type: 'money', currency: type.currency ?? '', scale: type.scale ?? 0, ...range }
		}
	}
}

function compileCondition(condition: StoredCondition): DecisionTableCondition {
	return typeof condition === 'string' && isUuidV7(condition) ? compiledName(condition) : condition
}

export function compileCell(cell: StoredCell): DecisionTableCell {
	return Array.isArray(cell) ? cell.map(item => compileCondition(item as StoredCondition)) : compileCondition(cell as StoredCondition)
}

/** 存放格式的 `when`（也是區域裡的一個方塊）換成 bedrock 的寫法。 */
export function compileWhen(when: StoredWhen): DecisionTableWhen {
	return Object.fromEntries(Object.entries(when).map(([column, cell]) => [compiledName(column), compileCell(cell)]))
}

export function compileValue(value: StoredValue): DecisionTableValue {
	return typeof value === 'string' && isUuidV7(value) ? compiledName(value) : value
}

/**
 * 編譯一張（通過寫入時檢查、引用都解析得到的）表。`columns`、`outputs` 照表裡的順序，給每個欄和輸出看得到的型別。
 */
export function compileDecisionTable(table: StoredDecisionTable, columns: readonly TypedElement[], outputs: readonly TypedElement[]): DecisionTable {
	return {
		inputs: Object.fromEntries(columns.map(column => [compiledName(column.id), bedrockType(column.type)])),
		outputs: Object.fromEntries(outputs.map(output => [compiledName(output.id), bedrockGiven(output.type)])),
		hitPolicy: table.hitPolicy,
		...(table.deny ? { deny: { output: compiledName(table.deny.output), values: table.deny.values.map(compileValue) } } : {}),
		rules: table.rules.map(rule => ({ id: compiledName(rule.id), ...(rule.when ? { when: compileWhen(rule.when) } : {}), then: Object.fromEntries(Object.entries(rule.then).map(([output, value]) => [compiledName(output), compileValue(value)])) })),
		...(table.infeasible && table.infeasible.length > 0 ? { infeasible: table.infeasible.map(item => ({ id: compiledName(item.id), when: compileWhen(item.when) })) } : {}),
	}
}

// ---- 換回存放格式的寫法 ----

/** bedrock 的名稱換回 ID（不是 ID 衍生的名稱時原樣）。 */
export function idOf(name: string): string {
	return lifecycleElementIdOfName(name) ?? name
}

function storedCondition(condition: DecisionTableCondition): StoredCondition {
	return typeof condition === 'string' ? idOf(condition) : condition
}

/** 區域的一個方塊（以欄 ID 為 key）。 */
export type StoredBox = StoredWhen
/** 區域：互不相交的方塊（`bedrock/decision` 的寫法，名稱換回 ID）。 */
export type StoredRegion = readonly StoredBox[]

export function storedRegion(region: DecisionTableRegion): StoredRegion {
	return region.map(box => Object.fromEntries(Object.entries(box).map(([column, cell]) => [idOf(column), Array.isArray(cell) ? cell.map(item => storedCondition(item as DecisionTableCondition)) : storedCondition(cell as DecisionTableCondition)])))
}

/** bedrock 的字面值（`{ type, value }`）換回存放的值：enum 是 enum 值或狀態的 ID，數值是十進位字串。 */
export function storedValue(literal: Readonly<{ type: string; value: string | boolean }>): StoredValue {
	return typeof literal.value === 'string' && literal.type === 'enum' ? idOf(literal.value) : literal.value
}

/** 一組輸入（見證、match 的輸入）換回以欄 ID 為 key 的值。 */
export function storedInputs(inputs: DecisionTableInputs): Readonly<Record<string, StoredInput>> {
	return Object.fromEntries(Object.entries(inputs).map(([column, literal]) => [idOf(column), 'absent' in literal ? NO_VALUE : storedValue(literal)]))
}

/** 存放的值和 bedrock 的字面值是否相同（數值依數學上的值比較，11 §8〔推得：D369〕）。 */
export function sameValue(value: StoredValue, literal: Readonly<{ type: string; value: string | boolean }>): boolean {
	if (typeof value === 'boolean' || typeof literal.value === 'boolean') return value === literal.value
	if (literal.type === 'enum') return idOf(literal.value) === value
	return isDecimalString(value) && isDecimalString(literal.value) && compareDecimals(value, literal.value) === 0
}

/** 一個值的 bedrock 字面值（match 的輸入）：`type` 照欄的型別；可以不給的欄沒有值（null 或 {@link NO_VALUE}）時是 `{ absent: true }`（D498 (1)）。 */
export function literalFor(type: ValueType, value: StoredInput | null): Readonly<{ type: string; value: string | boolean; currency?: string }> | Readonly<{ absent: true }> | undefined {
	if (value === null || typeof value === 'object') return 'optional' in type && type.optional ? NO_VALUE : undefined
	switch (type.type) {
		case 'boolean':
			return typeof value === 'boolean' ? { type: 'boolean', value } : undefined
		case 'enum':
		case 'states':
			return typeof value === 'string' ? { type: 'enum', value: isUuidV7(value) ? compiledName(value) : value } : undefined
		case 'money':
			return typeof value === 'string' ? { type: 'money', value, currency: type.currency ?? '' } : undefined
		default:
			return typeof value === 'string' ? { type: type.type, value } : undefined
	}
}

/** 一個方塊裡有沒有欄（`{}` 是整個值域）。 */
export function isWholeBox(box: StoredBox): boolean {
	return isRecord(box) && Object.keys(box).length === 0
}
