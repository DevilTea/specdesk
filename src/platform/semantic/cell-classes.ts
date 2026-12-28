import { canonical, shift } from './boundary-coverage'
import type { ResolvedColumn } from './decision-table-check'
import { compareDecimals, isAbsence, isDecimalString, latticeScale, NO_VALUE, type StoredCell, type StoredCondition, type StoredInput } from './decision-table'

// 格子的條件和值（guard 抽象、推出的 guard、例子表共用）。

/** 值在不在格子的條件裡（數值依數學上的值；例子表檢查路徑上由操作觸發的事件也用，`examples-check.ts`）。 */
export function cellHas(cell: StoredCell, value: StoredInput, numeric: boolean): boolean {
	return Array.isArray(cell) ? cell.some(item => conditionHas(item as StoredCondition, value, numeric)) : conditionHas(cell as StoredCondition, value, numeric)
}

function conditionHas(condition: StoredCondition, value: StoredInput, numeric: boolean): boolean {
	// 沒有值（D498 (1)）：只有 `{ absent: true }` 成立；單一的值和區間只在有值時成立。
	if (isAbsence(condition)) return condition.absent === (typeof value === 'object')
	if (typeof condition === 'boolean') return condition === value
	if (typeof condition === 'string') return numeric && typeof value === 'string' && isDecimalString(condition) && isDecimalString(value) ? compareDecimals(value, condition) === 0 : condition === value
	if (typeof value !== 'string' || !isDecimalString(value)) return false
	return (condition.gt === undefined || compareDecimals(value, condition.gt) > 0)
		&& (condition.gte === undefined || compareDecimals(value, condition.gte) >= 0)
		&& (condition.lt === undefined || compareDecimals(value, condition.lt) < 0)
		&& (condition.lte === undefined || compareDecimals(value, condition.lte) <= 0)
}

export function isNumeric(type: ResolvedColumn['type']): type is Extract<ResolvedColumn['type'], { type: 'integer' | 'decimal' | 'money' }> {
	return type.type === 'integer' || type.type === 'decimal' || type.type === 'money'
}

/** 一個變數能分出差別的值：候選值依它在每個條件裡的成立與否分類，每一類取最小的代表值。 */
export function classesOf(variable: Readonly<{ type: ResolvedColumn['type']; conditions: readonly StoredCell[] }>): readonly StoredInput[] {
	const { type } = variable
	let candidates: StoredInput[]
	if (type.type === 'boolean') candidates = [false, true]
	else if (type.type === 'enum') candidates = type.values.map(item => item.id)
	else if (type.type === 'states') candidates = [...type.states]
	else {
		const scale = latticeScale(type)
		const points = new Set<string>()
		for (const cell of variable.conditions) {
			for (const condition of (Array.isArray(cell) ? cell : [cell]) as StoredCondition[]) {
				const ends = typeof condition === 'string' ? [condition] : typeof condition === 'object' && !isAbsence(condition) ? [condition.gt, condition.gte, condition.lt, condition.lte].filter((end): end is string => end !== undefined) : []
				for (const end of ends) for (const step of [-1, 0, 1] as const) points.add(canonical(shift(end, step, scale)))
			}
		}
		if (type.min !== undefined) points.add(canonical(type.min))
		if (type.max !== undefined) points.add(canonical(type.max))
		if (points.size === 0) points.add(canonical(type.min ?? '0'))
		candidates = [...points]
			.filter(value => (type.min === undefined || compareDecimals(value, type.min) >= 0) && (type.max === undefined || compareDecimals(value, type.max) <= 0))
			.sort(compareDecimals)
	}
	if ('optional' in type && type.optional) candidates.push(NO_VALUE)
	const numeric = isNumeric(type)
	const seen = new Set<string>()
	const classes: StoredInput[] = []
	for (const value of candidates) {
		const signature = variable.conditions.map(cell => cellHas(cell, value, numeric) ? '1' : '0').join('')
		if (seen.has(signature)) continue
		seen.add(signature)
		classes.push(value)
	}
	return classes
}
