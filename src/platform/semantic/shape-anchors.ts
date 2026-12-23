import { isRecord, jsonPointer, type JsonValue } from '../../domain/validation'
import type { IndexedResource, ValidationDiagnostic } from '../derived-index/index'
import { anchorsOf, isNounAnchor } from './anchors'
import type { ExpressionWorld } from './expression-world'
import { nameMatch } from './names'
import type { StoredField, StoredFieldType, StoredNounType } from './noun-type'

/**
 * 錨點 `shape`（11 §6「形狀的錨點」、§7.3）：一條 Rule 說的是一個名詞的形狀（哪個欄位一定要有、合不合樣式）時，錨在那個名詞的欄位上：
 * `{ nounId, kind: "shape", fields: [["<欄位 ID>", …], …] }`，MCP 寫 `fields: ["infeasible.why"]`。
 *
 * - 路徑可以走進 `record`、list 的每一筆和裡面的清單，也走進 `{ noun }` 沿用的型別；不沿 ref 走到對方的清單（那是另一個名詞的形狀）。
 * - 指到不存在的欄位是 validate 的 `anchor.field_missing`（B 級）。名詞不存在、不是名詞、已軟刪除照結構性引用的一般規則。
 * - 依據（`shape-evidence.ts`）：欄位都存在就是結構正確；每個欄位都有至少一份範例資料或一列例子用到它、而且那個值合形狀時，是例子一致。
 */

/** 一個欄位的路徑走到的欄位；中間找不到或不能再往下走時是 undefined。 */
export function shapeField(type: StoredNounType | StoredFieldType | undefined, path: readonly string[], find: (field: StoredField, step: string) => boolean = (field, step) => field.id === step): readonly StoredField[] | undefined {
	const found: StoredField[] = []
	let here: StoredNounType | StoredFieldType | undefined = type
	for (const step of path) {
		const field: StoredField | undefined = here?.type === 'record' || here?.type === 'list' ? here.fields.find(item => find(item, step)) : undefined
		if (!field) return undefined
		found.push(field)
		here = field.type
	}
	return found
}

/** 路徑的顯示和 MCP 的寫法：欄位的 `key` 用 `.` 連接；解析不到時是 ID。 */
export function shapeFieldName(type: StoredNounType | undefined, path: readonly string[]): string {
	return shapeField(type, path)?.map(field => field.key).join('.') ?? path.join('.')
}

/** MCP 寫的 `fields` 的一項（`"infeasible.why"`，每一段是 `key` 或 ID）換成欄位 ID 的路徑。 */
export function resolveShapeField(type: StoredNounType | undefined, written: string): readonly string[] | undefined {
	return shapeField(type, written.split('.'), (field, step) => field.id === step || nameMatch(field.key) === nameMatch(step))?.map(field => field.id)
}

/** 讀取的 key 檢視：錨在名詞上的錨點的 `fields` 寫成 `key` 的路徑；解析不到的照存的寫 ID 陣列。 */
export function shapeAnchorKeyView(anchors: unknown, world: ExpressionWorld): unknown {
	if (!Array.isArray(anchors)) return anchors
	return anchors.map((anchor) => {
		if (!isRecord(anchor) || typeof anchor.nounId !== 'string' || !Array.isArray(anchor.fields)) return anchor as JsonValue
		const type = world.noun(anchor.nounId)?.type
		return { ...anchor, fields: anchor.fields.map(path => Array.isArray(path) && shapeField(type, path as string[]) ? shapeFieldName(type, path as string[]) : path as JsonValue) }
	})
}

/** 型別裡的欄位的路徑（給訊息列出可以寫的）。 */
function fieldPaths(type: StoredNounType | StoredFieldType | undefined, above = ''): readonly string[] {
	if (type?.type !== 'record' && type?.type !== 'list') return []
	return type.fields.flatMap(field => [`${above}${field.key}`, ...fieldPaths(field.type, `${above}${field.key}.`)])
}

const MAX_LISTED_FIELDS = 30

/** 名詞沒有這個欄位的說明（寫入時解析名稱和 validate 共用）。 */
export function missingFieldText(noun: string, type: StoredNounType | undefined, written: string): string {
	const paths = fieldPaths(type)
	if (paths.length === 0) return `${written} is not a field of the noun ${noun}: ${type ? 'its type has no fields' : 'it has no valid type'}; a shape anchor names fields of a list or record noun (11 §7.3).`
	return `${written} is not a field of the noun ${noun}; its fields are ${paths.slice(0, MAX_LISTED_FIELDS).join(', ')}${paths.length > MAX_LISTED_FIELDS ? ', …' : ''} (11 §7.3).`
}

/** `shape` 錨點指到的欄位不存在（B 級；Rule 或名詞實際上已刪除時是 warning）。名詞本身的問題由結構性引用報。 */
export function shapeAnchorFindings(resource: IndexedResource, world: ExpressionWorld, sourceDeleted: boolean): readonly ValidationDiagnostic[] {
	const anchors = anchorsOf(resource.data)
	return anchors.flatMap((anchor, position): readonly ValidationDiagnostic[] => {
		const noun = isNounAnchor(anchor) ? world.noun(anchor.nounId) : undefined
		if (!isNounAnchor(anchor) || !noun) return []
		const level = sourceDeleted || noun.deleted ? 'warning' as const : 'error' as const
		return anchor.fields.flatMap((path, at): readonly ValidationDiagnostic[] => shapeField(noun.type, path)
			? []
			: [{ level, code: 'anchor.field_missing', path: jsonPointer(jsonPointer(jsonPointer('/anchors', position), 'fields'), at), message: missingFieldText(world.keyOf(anchor.nounId) ?? anchor.nounId, noun.type, path.join('.')), file: resource.file, node: resource.id, target: anchor.nounId }])
	})
}
