import type { ResourceRevision } from '../../application/dto/revisions'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import type { FileNativePersistence, ResourceWriteResult, StoredResource } from '../../persistence/file-native'
import {
	embeddedNodes,
	SemanticValidationError,
	validateSemanticData,
	type SemanticData,
	type SemanticResourceKind,
} from './schema'

/**
 * 語意節點的讀寫（P1-01）：給服務內部和測試用，在一個儲存引擎實例（變更集的 worktree）上執行；MCP 的批次寫入工具和讀取工具
 * 是 P1-03。寫入照儲存引擎的 revision CAS（D134），內容檢查由集合登記的 `validate` 在獨占鎖裡做（`collections.ts`）。
 *
 * 這一層只做兩件事：
 *
 * - **內部 ID 一律由工具配發**（D57、D134）：節點本身的 ID 由儲存引擎配發；內嵌的 Rule、Clause 沒有 `id` 時在這裡配發。建立時
 *   不接受呼叫端帶來的內嵌 ID；改寫時帶 `id` 的內嵌節點必須是這個節點目前版本裡已經有的（保留它的 ID，改內容或順序），沒有
 *   `id` 的是新的。把 Rule 搬到另一個 Feature 是批次寫入的操作（P1-03）。
 * - **正規化**：關係目標依 ID 排序（目標是集合，順序沒有意義；spec-tool 也排序），所以同樣的內容寫出同樣的位元組；
 *   `uiNotNeeded: false` 等於沒有寫。重複的目標不合併，照 D250 拒絕。
 */

/** 寫入的內容：和儲存的格式相同，只是內嵌節點的 `id` 可以省略（新的節點），`uiNotNeeded` 可以是 `false`。 */
export type SemanticInput = Readonly<{
	story: SemanticData['story']
	feature: Omit<SemanticData['feature'], 'rules'> & Readonly<{ rules: readonly Readonly<{ id?: string; statement: string; uiNotNeeded?: boolean; notes?: string }>[] }>
	contract: Omit<SemanticData['contract'], 'clauses'> & Readonly<{ clauses: readonly Readonly<{ id?: string; statement: string; constrains?: readonly string[]; notes?: string }>[] }>
	scenario: SemanticData['scenario']
}>

/** 讀到的節點；`diagnostics` 是內容本身的檢查結果，只有繞過服務修改過的檔案才會不是空的。 */
export type SemanticNodeRead<Kind extends SemanticResourceKind> = StoredResource<SemanticData[Kind] & JsonObject> & Readonly<{ kind: Kind; diagnostics: readonly Diagnostic[] }>

export type SemanticWriteResult<Kind extends SemanticResourceKind> =
	| Readonly<{ ok: true; id: string; revision: ResourceRevision; data: SemanticData[Kind] }>
	| Extract<ResourceWriteResult, { ok: false }>

/** 建立一個語意節點；ID 由工具配發。內容不合法時丟出 {@link SemanticValidationError}。 */
export async function createSemanticNode<Kind extends SemanticResourceKind>(engine: FileNativePersistence, kind: Kind, input: SemanticInput[Kind]): Promise<Readonly<{ id: string; revision: ResourceRevision; data: SemanticData[Kind] }>> {
	const data = prepare(engine, kind, input, undefined)
	const created = await engine.collection(kind).create(data)
	return { id: created.id, revision: created.revision, data: data as unknown as SemanticData[Kind] }
}

/**
 * 以 revision CAS 改寫一個語意節點（整份內容取代）。`expectedRevision` 不是目前的 revision 時回傳衝突，不寫入；內容不合法時丟出
 * {@link SemanticValidationError}；已軟刪除的節點要先復原（`persistence.resource_deleted`）。
 */
export async function updateSemanticNode<Kind extends SemanticResourceKind>(engine: FileNativePersistence, kind: Kind, input: Readonly<{ id: string; expectedRevision: ResourceRevision; data: SemanticInput[Kind] }>): Promise<SemanticWriteResult<Kind>> {
	const collection = engine.collection(kind)
	const current = await collection.read(input.id)
	// 不存在、已刪除：交給儲存引擎回報（`persistence.resource_not_found`、`persistence.resource_deleted`，和其他資源一樣）；
	// 它在檢查內容之前就拒絕。
	if (!current || current.deleted) {
		await collection.update({ id: input.id, expectedRevision: input.expectedRevision, data: input.data as unknown as JsonObject })
		throw new TypeError(`The storage engine accepted an update of a ${current ? 'deleted' : 'missing'} ${kind}.`)
	}
	if (current.revision !== input.expectedRevision)
		return { ok: false, conflict: { code: 'revision_conflict', currentRevision: current.revision } }
	const data = prepare(engine, kind, input.data, current.data)
	const result = await collection.update({ id: input.id, expectedRevision: input.expectedRevision, data })
	if (!result.ok) return result
	return { ok: true, id: result.id, revision: result.revision, data: data as unknown as SemanticData[Kind] }
}

/** 讀一個語意節點，包括已軟刪除的；不存在時是 `undefined`。 */
export async function readSemanticNode<Kind extends SemanticResourceKind>(engine: FileNativePersistence, kind: Kind, id: string): Promise<SemanticNodeRead<Kind> | undefined> {
	const stored = await engine.collection<SemanticData[Kind] & JsonObject>(kind).read(id)
	return stored && { ...stored, kind, diagnostics: validateSemanticData(kind, stored.id, stored.data) }
}

/** 依 ID 列出一種語意節點；已軟刪除的預設不列出（D58）。 */
export async function listSemanticNodes<Kind extends SemanticResourceKind>(engine: FileNativePersistence, kind: Kind, options: Readonly<{ includeDeleted?: boolean }> = {}): Promise<readonly SemanticNodeRead<Kind>[]> {
	const stored = await engine.collection<SemanticData[Kind] & JsonObject>(kind).list(options)
	return stored.map(item => ({ ...item, kind, diagnostics: validateSemanticData(kind, item.id, item.data) }))
}

/** 軟刪除（D58）：保留 ID 和內容。指向它的關係只產生警告（D110，P1-04）。 */
export function deleteSemanticNode(engine: FileNativePersistence, kind: SemanticResourceKind, input: Readonly<{ id: string; expectedRevision: ResourceRevision }>): Promise<ResourceWriteResult> {
	return engine.collection(kind).delete(input)
}

/** 復原已軟刪除的節點（D58）。 */
export function restoreSemanticNode(engine: FileNativePersistence, kind: SemanticResourceKind, input: Readonly<{ id: string; expectedRevision: ResourceRevision }>): Promise<ResourceWriteResult> {
	return engine.collection(kind).restore(input)
}

// ---- 內部 ----

const EMBEDDED_FIELD: Readonly<Partial<Record<SemanticResourceKind, 'rules' | 'clauses'>>> = Object.freeze({ feature: 'rules', contract: 'clauses' })

/**
 * 配發內嵌節點的 ID、正規化。`current` 是改寫前的內容（建立時是 undefined）。只處理看得懂的部分，其餘原樣交給
 * 集合的內容檢查回報。
 */
function prepare(engine: FileNativePersistence, kind: SemanticResourceKind, input: unknown, current: JsonObject | undefined): JsonObject {
	if (!isRecord(input)) throw new SemanticValidationError(`The ${kind} is not a JSON object.`, [{ code: 'semantic.invalid_value', path: '', message: 'A semantic node is a JSON object.' }])
	const data: Record<string, unknown> = { ...input }
	const field = EMBEDDED_FIELD[kind]
	if (field && Array.isArray(data[field])) {
		const known = new Set(current ? embeddedNodes(kind, current).map(node => node.id) : [])
		const issues: Diagnostic[] = []
		data[field] = (data[field] as unknown[]).map((item, index) => {
			if (!isRecord(item)) return item
			const node: Record<string, unknown> = { ...item }
			const at = jsonPointer(jsonPointer(jsonPointer('', field), index), 'id')
			if (node.id === undefined) node.id = engine.generateId()
			else if (typeof node.id !== 'string' || !known.has(node.id)) {
				issues.push(current
					? { code: 'semantic.unknown_node_id', path: at, message: `${String(node.id)} is not a ${kind === 'feature' ? 'Rule' : 'Clause'} of this ${kind}; leave id out for a new one (IDs are assigned by the tool, D134).` }
					: { code: 'semantic.id_assigned_by_caller', path: at, message: `A new ${kind} gets new ${field} IDs from the tool; leave id out (D134).` })
			}
			if (node.uiNotNeeded === false) delete node.uiNotNeeded
			if (Object.hasOwn(node, 'constrains')) node.constrains = sortedTargets(node.constrains)
			return node
		})
		if (issues.length > 0) throw new SemanticValidationError(`The ${kind} names ${field} IDs the tool did not assign to it.`, issues)
	}
	for (const relation of ['motivates', 'demonstrates', 'constrains']) {
		if (Object.hasOwn(data, relation)) data[relation] = sortedTargets(data[relation])
	}
	return data as JsonObject
}

/** 關係目標依 ID 排序；不是字串陣列時原樣留給內容檢查。 */
function sortedTargets(value: unknown): unknown {
	if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return value
	return [...value].sort((left: string, right: string) => left < right ? -1 : left > right ? 1 : 0)
}
