// `record` 的型別（D498 (3)）：沿欄位的 key 走進去、展開成一層一層的欄位。型別檢查、展開（lowering.ts）和 JSON Schema 共用，「哪一個欄位、經過哪些可以沒有值的 `record`」
// 只有一份。
import type { DeepReadonly } from '../core/types'
import type { ExpressionDefinition, ExpressionFieldType, ExpressionListType, ExpressionNode, ExpressionRecordType } from './types'

type Definition = DeepReadonly<ExpressionDefinition>
export type FieldType = DeepReadonly<ExpressionFieldType>
export type RecordType = DeepReadonly<ExpressionRecordType>

export function isRecordType(type: { readonly type: string } | undefined): type is RecordType {
	return type?.type === 'record'
}

/** 一定沒有值的寫法（D498 (1)）：`{ absent: true }`，和每一支、每一個都是它的 `if`、`coalesce`。 */
export function alwaysAbsent(node: DeepReadonly<ExpressionNode>): boolean {
	if ('absent' in node)
		return true
	if (!('op' in node))
		return false
	if (node.op === 'checked')
		return !node.required && alwaysAbsent(node.arg)
	return node.op === 'if' ? alwaysAbsent(node.then) && alwaysAbsent(node.else) : node.op === 'coalesce' && node.args.every(alwaysAbsent)
}

/** 展開之後的定義裡沒有 `record`；走到這裡是 lowering.ts 的錯。 */
export function notLowered(): never {
	throw new Error('Internal error: a record reached the scalar core')
}

/** 有沒有 `record` 的型別：名詞、list 的欄位，或公式。 */
export function hasRecordTypes(definition: Definition): boolean {
	for (const name in definition.nouns) {
		const type = definition.nouns[name]!.type
		if (type.type === 'record')
			return true
		if (type.type === 'list') {
			for (const field in type.fields) {
				if (type.fields[field]!.type === 'record')
					return true
			}
		}
	}
	for (const name in definition.formulas) {
		if (definition.formulas[name]!.type.type === 'record')
			return true
	}
	return false
}

/** 走到的欄位。`passed` 是經過的（不含最後一個）可以沒有值的 `record`，每一個是從頭開始的 key；`at` 是第幾個 key 走不下去。 */
export type RecordWalk
	= | { readonly type: FieldType, readonly passed: readonly (readonly string[])[] }
		| { readonly error: { readonly at: number, readonly reason: 'unknown-field' | 'not-record' } }

/** 從 `start` 依序走 `keys`；`start` 自己可以沒有值時也算經過。 */
export function walkRecord(start: FieldType, keys: readonly string[]): RecordWalk {
	const passed: (readonly string[])[] = []
	let type = start
	for (const [at, key] of keys.entries()) {
		if (!isRecordType(type))
			return { error: { at, reason: 'not-record' } }
		if (type.optional)
			passed.push(keys.slice(0, at))
		const next: FieldType | undefined = Object.hasOwn(type.fields, key) ? type.fields[key] : undefined
		if (!next)
			return { error: { at, reason: 'unknown-field' } }
		type = next
	}
	return { type, passed }
}

/** 沿欄位走的一段：從 `list` 的一筆開始，走過幾層 `record`（`keys`），停在 ref 或最後一個欄位。 */
export interface FieldSegment {
	readonly list: string
	readonly keys: readonly string[]
	/** 這一段裡經過的可以沒有值的 `record`。 */
	readonly passed: readonly (readonly string[])[]
}
export type FieldWalk
	= | { readonly segments: readonly FieldSegment[], readonly type: FieldType }
		| { readonly error: { readonly at: number, readonly reason: 'unknown-field' | 'not-followed', readonly list: string, readonly field: string } }

/**
 * `{ field, follow }`：從 `list` 的一筆開始，經過 `record` 的欄位時往裡面走，經過 ref 時換成對方那一筆（D467 (3)、D498 (3)）。`error` 的 `at` 是第幾個 key（0 是 `field`）：欄位不存在，
 * 或不是最後一個卻不是 ref 也不是 `record`。ref 指到的 list 要先檢查過。
 */
export function walkFields(definition: Definition, list: string, field: string, follow: readonly string[] = []): FieldWalk {
	const all = [field, ...follow]
	const segments: FieldSegment[] = []
	let current = list
	let keys: string[] = []
	let passed: (readonly string[])[] = []
	let fields = (definition.nouns[current]!.type as ExpressionListType).fields as Readonly<Record<string, FieldType>>
	for (const [at, key] of all.entries()) {
		const type = Object.hasOwn(fields, key) ? fields[key]! : undefined
		if (!type)
			return { error: { at, reason: 'unknown-field', list: current, field: key } }
		keys = [...keys, key]
		if (at === all.length - 1) {
			segments.push({ list: current, keys, passed })
			return { segments, type }
		}
		if (isRecordType(type)) {
			if (type.optional)
				passed = [...passed, keys]
			fields = type.fields
			continue
		}
		if (type.type !== 'ref')
			return { error: { at, reason: 'not-followed', list: current, field: key } }
		segments.push({ list: current, keys, passed })
		current = type.list
		keys = []
		passed = []
		fields = (definition.nouns[current]!.type as ExpressionListType).fields as Readonly<Record<string, FieldType>>
	}
	throw new Error('Internal error: a field walk always has a field')
}
