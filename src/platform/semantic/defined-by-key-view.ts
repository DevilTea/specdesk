import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonValue } from '../../domain/validation'
import { DEFINED_BY_KINDS, type DefinedByKind } from './defined-by'
import { worldOutputs, type ExpressionWorld } from './expression-world'
import { asciiLower } from './noun-type'

/**
 * 名稱寫的 `definedBy` 和決策表輸出的引用（D468；11 §2「MCP 的 key 檢視」〔推得：D323、D324、D341〕）：
 *
 * - **寫入**（{@link resolveDefinedByNames}）：`{ formula | predicate: <名稱或 ID> }`、`{ output: "<表的 key>.<輸出的 key>" | <輸出 ID> }`。名稱在整批套用之後的
 *   Workspace 上解析，只看沒有刪除的定義（D341）；找不到、同名的超過一個或種類不對時整批拒絕。ID 原樣存，目標不存在或種類不對由 validate 報（B 級）。
 * - **讀取**（{@link definedByKeyView}）：名稱原樣寫回會解析回同一個 ID 時寫名稱，否則寫 ID，讀到的內容原樣寫回存檔逐字相同。
 * - 決策表輸出的名稱 `<表的 key>.<輸出的 key>`（{@link resolveOutputName}、{@link outputKeyName}）也給公式、Predicate 和決策表輸入欄的 `{ output }` 用。
 */

type Resolution = Readonly<{ id: string } | { problem: string; ambiguous?: true }>

function deletedHint(deleted: readonly Readonly<{ kind: string; id: string }>[], what: string): string {
	return deleted.length > 0
		? ` A deleted definition holds no name (D341): ${deleted.map(entry => `${entry.kind} ${entry.id}`).join(', ')}; restore it, or write its ID.`
		: ` Create the ${what} (in this batch or before), or check the spelling (names are camelCase, compared ignoring case).`
}

/** 一個名稱換成這種定義的 ID（只看名稱空間裡沒有刪除的定義）。 */
function resolveDefinitionName(world: ExpressionWorld, name: string, kind: 'formula' | 'predicate' | 'decisionTable'): Resolution {
	const found = world.resolveName(name)
	const what = kind === 'decisionTable' ? 'decision table' : kind
	if (found.status === 'missing') return { problem: `${JSON.stringify(name)} is not the name of a live ${what} in this change set after this batch.${deletedHint(found.deleted, what)}` }
	if (found.status === 'ambiguous') return { ambiguous: true, problem: `${JSON.stringify(name)} names more than one live definition (${found.matches.map(entry => `${entry.kind} ${entry.id}`).join(', ')}); names are unique ignoring case and validate reports this as an error (D324, D341). Write the ID, or rename all but one first.` }
	if (found.kind !== kind) return { problem: `${JSON.stringify(name)} names the ${found.kind} ${found.id}, not a ${what}.` }
	return { id: found.id }
}

/** `<表的 key>.<輸出的 key>` 換成輸出 ID（表的名稱照名稱空間解析，輸出的 `key` 依 ASCII 小寫比對）；ID 原樣。 */
export function resolveOutputName(world: ExpressionWorld, written: string): Resolution {
	if (isUuidV7(written)) return { id: written }
	const name: string = written
	const dot = name.indexOf('.')
	if (dot <= 0) return { problem: `${JSON.stringify(name)} is not <decision table key>.<output key> or an output ID (11 §8, D468).` }
	const table = resolveDefinitionName(world, name.slice(0, dot), 'decisionTable')
	if (!('id' in table)) return table
	const key = name.slice(dot + 1)
	const outputs = [...worldOutputs(world).values()].filter(output => output.table.id === table.id && asciiLower(output.key) === asciiLower(key))
	if (outputs.length !== 1) return { problem: `${JSON.stringify(key)} is not an output of the decision table ${name.slice(0, dot)}; write <decision table key>.<output key> or the output's ID (11 §8, D468).` }
	return { id: outputs[0]!.id }
}

/** 輸出 ID 的讀取寫法：`<表的 key>.<輸出的 key>` 原樣寫回會解析回同一個 ID 時寫它，否則寫 ID。 */
export function outputKeyName(world: ExpressionWorld, id: string): string {
	const output = worldOutputs(world).get(id)
	if (!output) return id
	const name = `${output.table.key}.${output.key}`
	const back = resolveOutputName(world, name)
	return 'id' in back && back.id === id ? name : id
}

/** 寫入的 `definedBy` 有沒有要等整批套用之後才解析的名稱。 */
export function definedByHasNames(value: unknown): boolean {
	return isRecord(value) && DEFINED_BY_KINDS.some(kind => typeof value[kind] === 'string' && !isUuidV7(value[kind]))
}

/**
 * 寫入的 `definedBy` 裡的名稱換成 ID（`path` 是請求裡 `definedBy` 的位置）。形狀不對時原樣回傳，交給內容檢查（A 級，`semantic.defined_by_invalid`）。
 */
export function resolveDefinedByNames(value: unknown, world: ExpressionWorld, path: string): Readonly<{ value: unknown; issues: readonly Diagnostic[] }> {
	if (!isRecord(value) || Object.keys(value).length !== 1) return { value, issues: [] }
	const kind = DEFINED_BY_KINDS.find(candidate => Object.hasOwn(value, candidate))
	const name = kind === undefined ? undefined : value[kind]
	if (kind === undefined || typeof name !== 'string' || isUuidV7(name)) return { value, issues: [] }
	const resolved = kind === 'output' ? resolveOutputName(world, name) : resolveDefinitionName(world, name, kind)
	if ('id' in resolved) return { value: { [kind]: resolved.id }, issues: [] }
	return { value, issues: [{ ...(resolved.ambiguous ? { code: 'semantic.defined_by_ambiguous' } : { code: 'semantic.defined_by_unresolved' }), path: jsonPointer(path, kind), message: `definedBy.${kind}: ${resolved.problem} definedBy names the formula, predicate or decision table output (<table>.<output>) that computes this noun (11 §2, D468).` }] }
}

/** 讀取的 key 檢視：`definedBy` 的目標寫回會解析回同一個 ID 時寫名稱，否則寫 ID。形狀不對時照原樣。 */
export function definedByKeyView(value: unknown, world: ExpressionWorld): JsonValue {
	if (!isRecord(value) || Object.keys(value).length !== 1) return value as JsonValue
	const kind = DEFINED_BY_KINDS.find(candidate => Object.hasOwn(value, candidate)) as DefinedByKind | undefined
	const id = kind === undefined ? undefined : value[kind]
	if (kind === undefined || typeof id !== 'string' || !isUuidV7(id)) return value as JsonValue
	if (kind === 'output') return { output: outputKeyName(world, id) }
	const key = world.keyOf(id)
	if (key === undefined) return value as JsonValue
	const back = resolveDefinitionName(world, key, kind)
	return { [kind]: 'id' in back && back.id === id ? key : id }
}
