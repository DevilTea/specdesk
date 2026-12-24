import { isRecord } from '../../domain/validation'

/** 平台自己組出來的條件（存放格式的 Predicate）：常數先化簡，所以永遠成立、永遠不成立都是同一個物件，可以直接比。 */

export const TRUE = Object.freeze({ op: 'eq', args: [{ literal: { type: 'boolean', value: true } }, { literal: { type: 'boolean', value: true } }] })
export const FALSE = Object.freeze({ op: 'not', args: [TRUE] })

/** 都成立、任一成立、不成立（沒有條件是永遠成立）；照順序求值，前面的確定了後面的不求。 */
export const allOf = (parts: readonly unknown[]): unknown => {
	const rest = [...new Set(parts)].filter(part => part !== TRUE)
	return rest.includes(FALSE) ? FALSE : rest.length === 0 ? TRUE : rest.length === 1 ? rest[0] : { op: 'all', args: rest }
}
export const anyOf = (parts: readonly unknown[]): unknown => {
	const rest = [...new Set(parts)].filter(part => part !== FALSE)
	return rest.includes(TRUE) ? TRUE : rest.length === 0 ? FALSE : rest.length === 1 ? rest[0] : { op: 'any', args: rest }
}
export const notOf = (part: unknown): unknown => part === TRUE ? FALSE : part === FALSE ? TRUE : isRecord(part) && part.op === 'not' && Array.isArray(part.args) ? part.args[0] : { op: 'not', args: [part] }

/** 讀一筆 `record` 的運算式（不是 `if`、`coalesce`）的一個欄位（D498 (3)）：直接組的取那個欄位的運算式，省略的是沒有值；其他沿它讀進去。 */
export const readField = (value: unknown, field: string): unknown => {
	if (!isRecord(value) || value.absent === true) return ABSENT
	if (isRecord(value.record)) return value.record[field] ?? ABSENT
	// 取第一筆（D498 (2)）：選的還是同一筆，只拿它的一個欄位。
	if (value.op === 'collect') {
		const of = value.of === undefined ? { field, ...(value.as === undefined ? {} : { of: value.as }) } : chosenField(value.of, field)
		return of === ABSENT ? ABSENT : { ...value, of }
	}
	return { ...value, follow: [...(Array.isArray(value.follow) ? value.follow : []), field] }
}
const ABSENT = Object.freeze({ absent: true })

/** {@link readField}，`if`、`coalesce` 也可以：選到哪一筆照原本的條件；每一筆都沒有這個欄位時是沒有值。 */
export function chosenField(value: unknown, field: string): unknown {
	const choices = recordChoices(value).map(item => ({ condition: allOf(item.conditions), value: readField(item.value, field) }))
	if (choices.every(item => item.value === ABSENT)) return ABSENT
	return choices.slice(0, -1).reduceRight((rest, item) => ({ op: 'if', condition: item.condition, then: item.value, else: rest }), choices.at(-1)!.value)
}

/** 一筆 `record` 的運算式選到的每一筆（`if` 的兩支、`coalesce` 的每一個），和選到它的條件（照求值的順序）。 */
export function recordChoices(value: unknown, conditions: readonly unknown[] = []): readonly Readonly<{ conditions: readonly unknown[]; value: unknown }>[] {
	if (isRecord(value) && value.op === 'if') return [...recordChoices(value.then, [...conditions, value.condition]), ...recordChoices(value.else, [...conditions, notOf(value.condition)])]
	if (!isRecord(value) || value.op !== 'coalesce' || !Array.isArray(value.args)) return [{ conditions, value }]
	const found: Readonly<{ conditions: readonly unknown[]; value: unknown }>[] = []
	let before = conditions
	for (const [index, item] of (value.args as readonly unknown[]).entries()) {
		const given = isPresent(item)
		// 最後一個沒有值時就是整個沒有值，不必再分。
		found.push(...recordChoices(item, index === (value.args as readonly unknown[]).length - 1 ? before : [...before, given]))
		before = [...before, notOf(given)]
	}
	return found
}

export const isPresent = (node: unknown): unknown => ({ op: 'isPresent', args: [node] })

/**
 * 一個有值的 enum 運算式是不是這幾個值（enum 值 ID）之一（`onlyIf` 的條件，D509）。`if`、`coalesce` 逐支看：`if` 的每一支都要和比較的另一邊有交集（D375），整個拿去比會是型別錯誤。
 * 字面值馬上知道，讀到的值直接比。
 */
export function isAmong(value: unknown, values: readonly string[]): unknown {
	if (!isRecord(value) || value.absent === true) return FALSE
	if (isRecord(value.literal)) return values.includes(String(value.literal.value)) ? TRUE : FALSE
	const either = (condition: unknown, then: unknown, otherwise: unknown): unknown => {
		const [yes, no] = [isAmong(then, values), isAmong(otherwise, values)]
		return yes === no ? yes : allOf([anyOf([notOf(condition), yes]), anyOf([condition, no])])
	}
	if (value.op === 'if') return either(value.condition, value.then, value.else)
	if (value.op === 'coalesce' && Array.isArray(value.args)) {
		const [first, ...rest] = value.args as unknown[]
		return rest.length === 0 ? isAmong(first, values) : either(isPresent(first), first, { op: 'coalesce', args: rest })
	}
	return { op: 'in', args: [value, values.map(item => ({ literal: { type: 'enum', value: item } }))] }
}
