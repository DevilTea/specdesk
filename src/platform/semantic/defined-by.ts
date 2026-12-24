import { canonicalExpressionDecimal, parseExpressionDuration, parseExpressionInstant } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic } from '../../domain/validation'
import { onlyIfOf, onlyIfText, type StoredField, type StoredFieldType, type StoredNounType, type StoredScalarType, type StoredValueType } from './noun-type'

/**
 * 由定義算出的名詞和定義之間的依賴（建模擴充第 2 步；11 §2「由定義算出的名詞」〔共識：D468、D485〕、§8、21 §5「建模擴充的邊」〔共識：D468〕）。
 *
 * **`definedBy`**：名詞選填的 `{ formula }`、`{ predicate }` 或 `{ output }`（決策表的輸出），存定義的內部 ID，一個名詞最多一個。
 * - 形狀不對（不是剛好其中一種、不是 ID）是 A 級，寫入拒絕（`semantic.defined_by_invalid`）。
 * - 目標不存在（`noun.defined_by_missing`）、種類不對（`noun.defined_by_kind`）、型別不同（`noun.defined_by_type`）是 B 級（D472）；目標所在的 Rule
 *   實際上已刪除只警告（`noun.defined_by_deleted`，D110）。
 * - 型別要完全相同（D485，{@link sameDefinedType}）：Predicate 是 boolean，公式是宣告的型別（`{ noun }` 換成那個名詞的型別），輸出是輸出的型別；比解析後的種類、
 *   scale、幣別、單位、`min`、`max`、`maxLength`、`pattern`（寫法相同才算相同）、集合的 `of`、enum 值（同一組 enum 值 ID）、可不可以不給（`optional`，D498 (1)）。名詞沒有 `type` 也算不同。
 *
 * **依賴圖**（`definition-graph.ts` 的 `definitionGraph`）：節點是有 `definedBy` 的名詞、公式和 Predicate、決策表；邊是名詞到它的 `definedBy`（輸出算那張表）、運算式的
 * `{ noun }`（只有有 `definedBy` 的名詞才往下走）、`{ formula }`、`{ predicate }`、`{ output }`，和決策表輸入欄的來源。公式型別的 `{ noun }` 是型別的引用，
 * 不是值的依賴，不算。
 * - **循環**是 B 級（D468、D472），不論閉包在不在同一條 Rule 裡：經過名詞或決策表的循環報 `semantic.dependency_cycle`，循環上的每個名詞、定義和表在指向循環的
 *   引用上各報一筆（所以只看幾個資源的驗證和整個 Workspace 的驗證結果相同）。只經過公式和 Predicate 的循環照舊由 `bedrock/expression` 報。
 * - **代換**（`definition-graph.ts` 的 `DefinitionGraph.substitute`）：`definedBy` 指到公式或 Predicate、型別相同、不在循環上的名詞，編譯時換成那個定義（「下游用算出來的值」，
 *   D468）：證明、抽樣看得到上下游的關聯，這個名詞也不再是自由的輸入。指到決策表輸出的名詞不能代換，照舊是名詞，值域是它的型別（= 輸出的型別），例子列
 *   求值時才照決策算（每張表各自檢查，D468 (2)）。
 */

export const DEFINED_BY_FIELD = 'definedBy'

export type DefinedByKind = 'formula' | 'predicate' | 'output'
export const DEFINED_BY_KINDS: readonly DefinedByKind[] = Object.freeze(['formula', 'predicate', 'output'])
export type DefinedByRef = Readonly<{ kind: DefinedByKind; target: string }>
export type StoredDefinedBy = Readonly<{ formula: string }> | Readonly<{ predicate: string }> | Readonly<{ output: string }>

/** 一個名詞的 `definedBy`（形狀不對時是 undefined）。 */
export function definedByOf(data: Readonly<Record<string, unknown>> | undefined): DefinedByRef | undefined {
	const value = data?.[DEFINED_BY_FIELD]
	if (!isRecord(value)) return undefined
	const keys = Object.keys(value)
	if (keys.length !== 1) return undefined
	const kind = DEFINED_BY_KINDS.find(candidate => candidate === keys[0])
	const target = kind === undefined ? undefined : value[kind]
	return kind !== undefined && isUuidV7(target) ? { kind, target } : undefined
}

/** `definedBy` 的形狀（A 級，寫入拒絕）：剛好一個 `formula`、`predicate` 或 `output`，值是內部 ID。 */
export function validateDefinedByField(value: unknown, path = `/${DEFINED_BY_FIELD}`): readonly Diagnostic[] {
	const shape = `definedBy is exactly one of { formula }, { predicate } or { output }: the formula, predicate or decision table output that computes this noun (11 §2, D468).`
	if (!isRecord(value)) return [{ code: 'semantic.defined_by_invalid', path, message: shape }]
	const keys = Object.keys(value)
	const unknown = keys.filter(key => !DEFINED_BY_KINDS.includes(key as DefinedByKind))
	if (unknown.length > 0) return unknown.map(key => ({ code: 'semantic.defined_by_invalid', path: jsonPointer(path, key), message: `${key} is not a field of definedBy; ${shape}` }))
	if (keys.length !== 1) return [{ code: 'semantic.defined_by_invalid', path, message: shape }]
	const kind = keys[0]!
	if (!isUuidV7(value[kind])) return [{ code: 'semantic.defined_by_invalid', path: jsonPointer(path, kind), message: `definedBy.${kind} is stored as the internal ID (a lowercase UUIDv7) of its target (D324); write names only through write_semantic_nodes, which turns them into IDs.` }]
	return []
}

// ---- 型別相同（D485）----

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
	if (!isRecord(value)) return JSON.stringify(value) ?? 'undefined'
	return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

/** 範圍的端點：數值依數學上的值，時間依秒數（D484 (2)：ISO 8601 照寫的存，比對時換成秒數）。 */
function bound(type: Readonly<{ type: string }>, value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined
	if (type.type === 'duration') return parseExpressionDuration(value) ?? value
	if (type.type === 'instant') return parseExpressionInstant(value) ?? value
	return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value) ? canonicalExpressionDecimal(value) : value
}

/** 型別裡決定值的部分（D485）：enum 值只比 ID 和傳輸值（`title` 是說明文字），順序不算；`scale` 沒寫是 0。 */
function typeKey(type: StoredValueType): string {
	return canonicalJson(typeParts(type))
}

/** 欄位（`record` 的，D498 (3)）比 ID、`key` 和型別，順序不算：同一個欄位 ID 才是同一個欄位，和 enum 值相同。 */
function typeParts(type: StoredFieldType): Readonly<Record<string, unknown>> {
	const record = type as Readonly<Record<string, unknown>>
	const out: Record<string, unknown> = { type: type.type }
	if (type.type === 'enum') out.values = [...type.values].map(item => [item.id, item.value]).sort((a, b) => a[0]!.localeCompare(b[0]!))
	// 裡面的清單（D508）另外比識別欄位、筆數上限和順序有沒有意義。
	if (type.type === 'list') Object.assign(out, { identity: type.identity, maxItems: type.maxItems, ordered: type.ordered })
	if (type.type === 'record' || type.type === 'list') out.fields = Object.fromEntries(type.fields.map(field => [field.id, { key: field.key, type: typeParts(field.type) }]))
	if (type.type === 'decimal' || type.type === 'money' || type.type === 'duration') out.scale = typeof record.scale === 'number' ? record.scale : 0
	// 集合直接寫的元素型別（補格式組 2d）和筆數上限。
	if (type.type === 'set') Object.assign(out, { of: typeof type.of === 'string' ? type.of : typeParts(type.of), ...(type.maxItems === undefined ? {} : { maxItems: type.maxItems }) })
	for (const key of ['currency', 'unit', 'maxLength', 'pattern', 'optional'] as const) if (record[key] !== undefined) out[key] = record[key]
	// 條件（D509）的值不算順序。
	if (type.onlyIf) out.onlyIf = Object.fromEntries(Object.entries(type.onlyIf).map(([key, values]) => [key, [...values].sort()]))
	for (const key of ['min', 'max'] as const) if (record[key] !== undefined) out[key] = bound(type, record[key])
	return out
}

/** 名詞的型別和定義的型別是否完全相同（D485）。名詞沒有型別、或是 list 時是 false。 */
export function sameDefinedType(noun: StoredNounType | undefined, definition: StoredValueType): boolean {
	return noun !== undefined && noun.type !== 'list' && typeKey(noun) === typeKey(definition)
}

/** 欄位的摘要；裡面的清單（D508）寫出它的欄位。 */
function describeFields(fields: readonly StoredField[]): string {
	const condition = (type: StoredFieldType): string => {
		const found = onlyIfOf(type, fields)
		return found ? ` only if ${onlyIfText(found)}` : ''
	}
	return `{ ${fields.map(({ key, type }) => `${key}: ${type.type === 'ref' ? 'ref' : type.type === 'list' ? `${type.optional ? 'optional ' : ''}${type.ordered ? 'ordered ' : ''}list of ${describeFields(type.fields)}` : describeStoredType(type)}${condition(type)}`).join('; ')} }`
}

/** 訊息用的型別摘要。 */
export function describeStoredType(type: StoredNounType | StoredScalarType | undefined): string {
	if (!type) return 'no type'
	if (type.type === 'list') return 'a list'
	if (type.type === 'record') return `${type.optional ? 'optional ' : ''}record ${describeFields(type.fields)}`
	const record = type as Readonly<Record<string, unknown>>
	const parts: string[] = []
	if (typeof record.scale === 'number') parts.push(`scale ${record.scale}`)
	if (typeof record.currency === 'string') parts.push(record.currency)
	if (isRecord(record.unit)) parts.push(`unit ${canonicalJson(record.unit)}`)
	if (record.min !== undefined) parts.push(`min ${String(record.min)}`)
	if (record.max !== undefined) parts.push(`max ${String(record.max)}`)
	if (typeof record.maxLength === 'number') parts.push(`maxLength ${record.maxLength}`)
	if (typeof record.pattern === 'string') parts.push(`pattern /${record.pattern}/`)
	if (type.type === 'set') parts.push(`of ${typeof type.of === 'string' ? type.of : type.of.type === 'ref' ? `ref to ${type.of.list}` : describeStoredType(type.of)}`)
	if (type.type === 'set' && type.maxItems !== undefined) parts.push(`maxItems ${type.maxItems}`)
	if (type.type === 'enum') parts.push(`values ${type.values.map(item => item.value).join(', ')}`)
	if (record.optional === true) parts.push('optional')
	return parts.length > 0 ? `${type.type} (${parts.join(', ')})` : type.type
}

