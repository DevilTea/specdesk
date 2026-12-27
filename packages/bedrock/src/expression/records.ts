// `record` 的型別（D498 (3)）：沿欄位的 key 走進去、展開成一層一層的欄位。型別檢查、展開（lowering.ts）和 JSON Schema 共用，「哪一個欄位、經過哪些可以沒有值的 `record`」
// 只有一份。
import type { DeepReadonly } from '../core/types'
import type { ExpressionDefinition, ExpressionFieldType, ExpressionInnerListType, ExpressionListSource, ExpressionListType, ExpressionNode, ExpressionOnlyIf, ExpressionOpenSetType, ExpressionOptional, ExpressionRecordType, ExpressionScalarType } from './types'
import { identityType } from './lists'

type Definition = DeepReadonly<ExpressionDefinition>
export type FieldType = DeepReadonly<ExpressionFieldType>
export type RecordType = DeepReadonly<ExpressionRecordType>
export type InnerListType = DeepReadonly<ExpressionInnerListType>

export function isRecordType(type: { readonly type: string } | undefined): type is RecordType {
	return type?.type === 'record'
}

/** `record` 或 list 的一筆裡面的清單（D498 (3)）。 */
export function isListType(type: { readonly type: string } | undefined): type is InnerListType {
	return type?.type === 'list'
}

export type OpenSetType = DeepReadonly<ExpressionOpenSetType>
/** 文字、整數或識別值的集合（open-sets.ts）；enum 值的集合不是。 */
export function isOpenSet(type: { readonly type: string } | undefined): type is OpenSetType {
	return type?.type === 'set' && 'of' in type
}
/** 集合裡的值的型別：識別值是對方識別欄位的型別。ref 指得到的定義才能問。 */
export function elementType(definition: Definition, { of }: OpenSetType): ExpressionScalarType {
	return of.type === 'ref' ? identityType(definition, of.list)! : of as ExpressionScalarType
}
const opened = new WeakMap<object, boolean>()
/** 是文字、整數或識別值的集合，或裡面有它的 `record`、清單。 */
export function holdsOpenSetType(type: FieldType): boolean {
	if (!isRecordType(type) && !isListType(type))
		return isOpenSet(type)
	const found = opened.get(type) ?? Object.values(type.fields)
		.some(holdsOpenSetType)
	opened.set(type, found)
	return found
}
/** 定義裡有沒有文字、整數或識別值的集合：型別或字面值，寫法都是 `type` 是 `set`、有 `of`。 */
export function writesOpenSet(value: unknown): boolean {
	if (typeof value !== 'object' || value === null)
		return false
	const { type, of } = value as Record<string, unknown>
	return (type === 'set' && of !== undefined) || Object.values(value)
		.some(writesOpenSet)
}

/** 這個欄位可能沒有值：可以不給，或有沒有由另一個欄位決定（`onlyIf`）。 */
export function mayLack(type: DeepReadonly<ExpressionOptional>): boolean {
	return type.optional === true || type.onlyIf !== undefined
}

/** `onlyIf` 看的欄位和它的值（形狀檢查保證剛好一個）。 */
export function onlyIfOf(type: { readonly onlyIf?: DeepReadonly<ExpressionOnlyIf> }): { readonly key: string, readonly values: readonly string[] } | undefined {
	if (!type.onlyIf)
		return undefined
	const [entry] = Object.entries(type.onlyIf)
	return entry && { key: entry[0], values: entry[1] }
}

/** 展開之後的型別改寫成另一份的：`onlyIf` 看的欄位也換成那一份的名稱。 */
export function renamed<T extends ExpressionOptional>(type: T, rename: (name: string) => string): T {
	const condition = onlyIfOf(type)
	return condition ? { ...type, onlyIf: { [rename(condition.key)]: condition.values } } : type
}

const listed = new WeakMap<object, boolean>()
/** 是清單，或裡面有清單的 `record`。 */
export function holdsList(type: FieldType): boolean {
	if (!isRecordType(type))
		return isListType(type)
	const found = listed.get(type) ?? Object.values(type.fields)
		.some(holdsList)
	listed.set(type, found)
	return found
}

/** 一組欄位裡的每份清單和走到它的 key；經過 `record`，不進清單裡面。 */
export function listsIn(fields: Readonly<Record<string, FieldType>>, keys: readonly string[] = []): readonly (readonly [readonly string[], InnerListType])[] {
	return Object.entries(fields)
		.flatMap(([key, type]) => isListType(type) ? [[[...keys, key], type] as const] : isRecordType(type) && holdsList(type) ? listsIn(type.fields, [...keys, key]) : [])
}

/** 逐筆求值的運算在讀的清單：`name` 是 list 名詞的名稱，或 `record` 名詞裡面的清單展開之後的名稱（`order.lines`）。 */
export interface ItemSource {
	readonly name: string
	readonly type: DeepReadonly<ExpressionListType>
}

/** 展開之後的定義裡，逐筆的運算讀的一定是 list 名詞或清單公式（兩者的名稱在同一個名稱空間）。 */
export function listName(list: DeepReadonly<ExpressionListSource>): string {
	return typeof list === 'string' ? list : notLowered()
}

/** 一定沒有值的寫法（D498 (1)）：`{ absent: true }`，和每一支、每一個都是它的 `if`、`coalesce`。 */
export function alwaysAbsent(node: DeepReadonly<ExpressionNode>): boolean {
	if ('absent' in node)
		return true
	if (!('op' in node))
		return false
	if (node.op === 'checked')
		return !node.required && alwaysAbsent(node.arg)
	if (node.op === 'collect')
		return node.of !== undefined && alwaysAbsent(node.of)
	return node.op === 'if' ? alwaysAbsent(node.then) && alwaysAbsent(node.else) : node.op === 'coalesce' && node.args.every(alwaysAbsent)
}

/** 展開之後的定義裡沒有 `record`，`concat` 只在清單公式的最外面（lists.ts 的 `listFormulaOf` 拆成一份一份）；走到這裡是 lowering.ts 的錯。 */
export function notLowered(): never {
	throw new Error('Internal error: a record reached the scalar core')
}

/** 有沒有 `record` 的型別：名詞、list 的欄位，或公式；list 的欄位是清單、有 `onlyIf`，和清單公式也算。 */
export function hasRecordTypes(definition: Definition): boolean {
	for (const name in definition.nouns) {
		const type = definition.nouns[name]!.type
		if (type.type === 'record')
			return true
		if (type.type === 'list') {
			for (const field in type.fields) {
				if (type.fields[field]!.type === 'record' || type.fields[field]!.type === 'list' || type.fields[field]!.onlyIf)
					return true
			}
		}
	}
	for (const name in definition.formulas) {
		if (isRecordType(definition.formulas[name]!.type) || isListType(definition.formulas[name]!.type))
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
		if (mayLack(type))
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
		| { readonly error: { readonly at: number, readonly reason: 'unknown-field' | 'not-followed', readonly list: string, readonly field: string, readonly type?: FieldType } }

/**
 * `{ field, follow }`：從 `list` 的一筆開始，經過 `record` 的欄位時往裡面走，經過 ref 時換成對方那一筆（D467 (3)、D498 (3)）。`error` 的 `at` 是第幾個 key（0 是 `field`）：欄位不存在，
 * 或不是最後一個卻不是 ref 也不是 `record`。ref 指到的 list 要先檢查過。
 */
export function walkFields(definition: Definition, list: ItemSource, field: string, follow: readonly string[] = []): FieldWalk {
	const all = [field, ...follow]
	const segments: FieldSegment[] = []
	let current = list.name
	let keys: string[] = []
	let passed: (readonly string[])[] = []
	let fields = list.type.fields as Readonly<Record<string, FieldType>>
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
			if (mayLack(type))
				passed = [...passed, keys]
			fields = type.fields
			continue
		}
		if (type.type !== 'ref')
			return { error: { at, reason: 'not-followed', list: current, field: key, type } }
		segments.push({ list: current, keys, passed })
		current = type.list
		keys = []
		passed = []
		fields = (definition.nouns[current]!.type as ExpressionListType).fields as Readonly<Record<string, FieldType>>
	}
	throw new Error('Internal error: a field walk always has a field')
}
