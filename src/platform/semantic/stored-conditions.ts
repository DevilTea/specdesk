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

export const isPresent = (node: unknown): unknown => ({ op: 'isPresent', args: [node] })
