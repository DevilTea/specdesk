import type { ResourceRevision } from '../../application/dto/revisions'
import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence, ResourceWriteResult, StoredResource } from '../../persistence/file-native'
import type { Anchor } from './anchors'
import type { DecisionTable } from './decision-table'
import {
	EMBEDDED_FIELDS,
	SemanticValidationError,
	validateSemanticData,
	type SemanticData,
	type SemanticResourceKind,
} from './schema'

/**
 * 語意節點的讀寫（P1-01）：給服務內部和測試用，在一個儲存引擎實例（變更集的 worktree）上執行；MCP 的批次寫入工具和讀取工具
 * 是 P1-03，它也要經過這裡（內嵌 ID 的配發只有這一層做）。寫入照儲存引擎的 revision CAS（D134），內容檢查由集合登記的
 * `validate` 在獨占鎖裡做（`collections.ts`）。
 *
 * - **內部 ID 一律由工具配發**（D57、D134，11 §2）：節點本身的 ID 由儲存引擎配發；內嵌的 Rule、Clause 沒有 `id` 時在這裡配發。
 *   建立時不接受呼叫端帶來的內嵌 ID；改寫時帶 `id` 的內嵌節點必須是這個節點目前版本裡已經有的（保留它的 ID，改內容或順序）。
 *   沒有 `id` 的一律是新的節點、拿到新的 ID：拿讀到的內容改寫時要把 `id` 帶回來，否則等於刪掉原本的節點再新增一個（照下一點，
 *   原本的節點被省略時整個寫入拒絕）。把 Rule 搬到另一個 Feature、Rule 和 Clause 互轉是批次寫入的操作（P1-03，`batch.ts`）。
 * - **內嵌節點的軟刪除**（D252）：改寫是整份內容取代，但刪除要明確：
 *   - `{ id, deleted: true }` 刪除這個節點：保留它原本的內容，加上刪除標記留在檔案裡（只能寫這兩個欄位；原樣帶回已存的完整
 *     內容加上 `deleted: true` 也算，內容不能改）；
 *   - 帶已刪除節點的 `id` 和完整內容（沒有 `deleted`）就是復原，內容以這次寫的為準；
 *   - 省略一個沒有刪除的節點：拒絕（`semantic.embedded_node_omitted`），不會默默刪掉，也不會默默保留；
 *   - 省略一個已刪除的節點：照原樣保留（讀取預設不列出已刪除的節點，拿讀到的內容改寫時本來就不會有它們）；
 *   - 已刪除的節點一律放在列表最後、依 ID 排序，所以讀到的內容原樣寫回時 revision 不變。
 * - **正規化**：關係目標依 ID 排序（目標是集合，順序沒有意義；spec-tool 也排序），所以同樣的內容寫出同樣的位元組；
 *   `uiNotNeeded: false`、`definition: false`（D280）等於沒有寫。重複的目標不合併，照 D250 拒絕。診斷的 `path` 一律對應呼叫端寫的位置：內容本身的檢查在
 *   排序之前做，儲存引擎回報的關係種類錯誤換回排序前的位置。
 */

type EmbeddedInput = Readonly<{ id?: string; statement: string; anchors?: readonly Anchor[]; decisionTable?: DecisionTable; notes?: string }> | Readonly<{ id: string; deleted: true }>

/** 寫入的內容：和儲存的格式相同，只是內嵌節點的 `id` 可以省略（新的節點）、可以寫成 `{ id, deleted: true }`（刪除），`uiNotNeeded`、`definition` 可以是 `false`。 */
export type SemanticInput = Readonly<{
	story: SemanticData['story']
	feature: Omit<SemanticData['feature'], 'rules'> & Readonly<{ rules: readonly (EmbeddedInput & Readonly<{ uiNotNeeded?: boolean; definition?: boolean }>)[] }>
	contract: Omit<SemanticData['contract'], 'clauses'> & Readonly<{ clauses: readonly (EmbeddedInput & Readonly<{ constrains?: readonly string[] }>)[] }>
	scenario: SemanticData['scenario']
}>

/** 讀取的選項：`includeDeletedNodes` 也列出已軟刪除的內嵌節點（D252，預設排除）。 */
export type SemanticReadOptions = Readonly<{ includeDeletedNodes?: boolean }>

/** 讀到的節點；`diagnostics` 是內容本身的檢查結果，只有繞過服務修改過的檔案才會不是空的。 */
export type SemanticNodeRead<Kind extends SemanticResourceKind> = StoredResource<SemanticData[Kind] & JsonObject> & Readonly<{ kind: Kind; diagnostics: readonly Diagnostic[] }>

export type SemanticWriteResult<Kind extends SemanticResourceKind> =
	| Readonly<{ ok: true; id: string; revision: ResourceRevision; data: SemanticData[Kind] }>
	| Extract<ResourceWriteResult, { ok: false }>

/** 建立一個語意節點；ID 由工具配發。內容不合法時丟出 {@link SemanticValidationError}。 */
export async function createSemanticNode<Kind extends SemanticResourceKind>(engine: FileNativePersistence, kind: Kind, input: SemanticInput[Kind]): Promise<Readonly<{ id: string; revision: ResourceRevision; data: SemanticData[Kind] }>> {
	const prepared = prepare(engine, kind, input, undefined)
	const created = await prepared.write(() => engine.collection(kind).create(prepared.data))
	return { id: created.id, revision: created.revision, data: prepared.data as unknown as SemanticData[Kind] }
}

/**
 * 以 revision CAS 改寫一個語意節點（整份內容取代，內嵌節點照上面的規則）。和儲存引擎的順序相同：不存在時丟出
 * `persistence.resource_not_found`；`expectedRevision` 不是目前的 revision 時回傳衝突，不檢查內容；已軟刪除的節點要先復原
 * （`persistence.resource_deleted`）；內容不合法時丟出 {@link SemanticValidationError}。
 */
export async function updateSemanticNode<Kind extends SemanticResourceKind>(engine: FileNativePersistence, kind: Kind, input: Readonly<{ id: string; expectedRevision: ResourceRevision; data: SemanticInput[Kind] }>): Promise<SemanticWriteResult<Kind>> {
	const collection = engine.collection(kind)
	const current = await collection.read(input.id)
	if (!current) throw new PersistenceError('persistence.resource_not_found', `The ${kind} ${input.id} does not exist.`)
	if (current.revision !== input.expectedRevision)
		return { ok: false, conflict: { code: 'revision_conflict', currentRevision: current.revision } }
	if (current.deleted) throw new PersistenceError('persistence.resource_deleted', `The ${kind} ${input.id} is deleted; restore it first.`)
	const prepared = prepare(engine, kind, input.data, current)
	const result = await prepared.write(() => collection.update({ id: input.id, expectedRevision: input.expectedRevision, data: prepared.data }))
	if (!result.ok) return result
	return { ok: true, id: result.id, revision: result.revision, data: prepared.data as unknown as SemanticData[Kind] }
}

/**
 * 讀取語意節點需要的最小介面：儲存引擎本身，或變更集服務交出來的唯讀檢視（`ChangeSetReader`），讀取工具（P1-03）用後者。
 */
export type SemanticSource = Readonly<{
	collection(kind: string): Readonly<{
		read(id: string): Promise<StoredResource | undefined>
		list(options?: Readonly<{ includeDeleted?: boolean }>): Promise<readonly StoredResource[]>
		/** 資源 ID，不讀內容：逐一讀、讀不懂的檔案只略過那一個（{@link list} 遇到讀不懂的檔案整個失敗）。 */
		ids(): Promise<readonly string[]>
	}>
	/** Asset 的 ID 和中繼資料（選用；`{{ref}}` 的顯示用來認出指向 Asset 的引用，P1-05）。 */
	assets?: Readonly<{
		ids(): Promise<readonly string[]>
		read(id: string): Promise<Readonly<{ deleted: boolean; metadata: Readonly<{ name: string }> }> | undefined>
	}>
}>

/** 讀一個語意節點，包括已軟刪除的節點本身；不存在時是 `undefined`。已軟刪除的內嵌節點預設不列出（D252）。 */
export async function readSemanticNode<Kind extends SemanticResourceKind>(source: SemanticSource, kind: Kind, id: string, options: SemanticReadOptions = {}): Promise<SemanticNodeRead<Kind> | undefined> {
	const stored = await source.collection(kind).read(id) as StoredResource<SemanticData[Kind] & JsonObject> | undefined
	return stored && present(kind, stored, options)
}

/** 依 ID 列出一種語意節點；已軟刪除的節點預設不列出（D58），已軟刪除的內嵌節點也是（D252）。 */
export async function listSemanticNodes<Kind extends SemanticResourceKind>(source: SemanticSource, kind: Kind, options: Readonly<{ includeDeleted?: boolean }> & SemanticReadOptions = {}): Promise<readonly SemanticNodeRead<Kind>[]> {
	const stored = await source.collection(kind).list(options) as readonly StoredResource<SemanticData[Kind] & JsonObject>[]
	return stored.map(item => present(kind, item, options))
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

function present<Kind extends SemanticResourceKind>(kind: Kind, stored: StoredResource<SemanticData[Kind] & JsonObject>, options: SemanticReadOptions): SemanticNodeRead<Kind> {
	const diagnostics = validateSemanticData(kind, stored.id, stored.data)
	const field = EMBEDDED_FIELDS[kind]
	const list = field ? (stored.data as JsonObject)[field] : undefined
	if (options.includeDeletedNodes === true || !field || !Array.isArray(list)) return { ...stored, kind, diagnostics }
	// 排除已刪除的內嵌節點：診斷的位置換成排除之後的位置，指向已刪除節點的診斷不列出（它們不在回傳的內容裡）。
	const isDeleted = (item: unknown) => isRecord(item) && item.deleted === true
	const filteredIndex: (number | undefined)[] = []
	let next = 0
	for (const item of list) filteredIndex.push(isDeleted(item) ? undefined : next++)
	const pattern = new RegExp(`^/${field}/(\\d+)(/.*)?$`, 'u')
	const visible = diagnostics.flatMap((item) => {
		const match = pattern.exec(item.path)
		if (!match) return [item]
		const index = filteredIndex[Number(match[1])]
		return index === undefined ? [] : [{ ...item, path: `/${field}/${index}${match[2] ?? ''}` }]
	})
	const data = { ...stored.data, [field]: list.filter(item => !isDeleted(item)) }
	return { ...stored, data, kind, diagnostics: visible }
}

type Prepared = Readonly<{
	data: JsonObject
	/** 執行儲存引擎的寫入；它回報的內容錯誤換回呼叫端寫的位置。 */
	write: <Result>(run: () => Promise<Result>) => Promise<Result>
}>

/**
 * 批次寫入（P1-03，`batch.ts`）準備內容時的額外條件。批次寫入把同一批對一個資源的操作依序套在記憶體裡的版本上，每一步都經過
 * {@link prepareSemanticData}，所以內嵌 ID 的配發、刪除和省略的規則和單一寫入完全相同。
 */
export type SemanticPrepareOptions = Readonly<{
	/** 這個資源本身的 ID（建立時是預先配發的 ID），內嵌節點不能和它相同；沒有給時用 `current` 的 ID。 */
	ownId?: string
	/**
	 * 工具自己配發或帶過來的內嵌 ID：同一批暫時代號預先配發的 ID（24 §1、D250），以及從其他 Feature、Contract 搬進來的節點
	 * （11 §2：換 Feature、Rule 和 Clause 互轉都不改 ID）。這個資源目前沒有、又帶著這些 ID 的節點是新的節點，保留這個 ID；
	 * 這些 ID 不是呼叫端挑的（D134）。
	 */
	carriedIds?: ReadonlySet<string>
	/**
	 * 這一次搬到其他檔案的內嵌節點：從這個資源省略時直接拿掉，不留刪除標記。搬移不是刪除（11 §2），節點在目的地以同一個 ID
	 * 繼續存在。
	 */
	movedOut?: ReadonlySet<string>
	/**
	 * 內容可以改寫、保持刪除標記的已刪除內嵌節點（寫成帶 `deleted: true` 的完整內容）。只給 Lifecycle 的原子改名用（P1-23，D286：已刪除的引用方
	 * 一起改寫名稱，復原後仍然有效，是 D252 的例外）；作者的編輯照 D252 不能改已刪除節點的內容。
	 */
	rewriteDeleted?: ReadonlySet<string>
}>

/** {@link prepareSemanticData} 的結果：正規化之後要寫的內容，以及把內容裡的位置換回呼叫端寫的位置的函式。 */
export type PreparedSemanticData = Readonly<{ data: JsonObject; mapPath: (path: string) => string }>

/**
 * 準備一份要寫入的語意節點內容（P1-03 的批次寫入用；單一寫入的 {@link createSemanticNode}、{@link updateSemanticNode} 走同一段
 * 程式）：配發內嵌節點的 ID、套用刪除和復原、檢查內容本身、正規化。`current` 是改寫前的版本（建立時是 undefined）。內容不合法時
 * 丟出 {@link SemanticValidationError}，診斷的位置是呼叫端寫的位置。
 */
export function prepareSemanticData(generateId: () => string, kind: SemanticResourceKind, input: unknown, current: Readonly<{ id: string; data: JsonObject }> | undefined, options: SemanticPrepareOptions = {}): PreparedSemanticData {
	const prepared = prepareWith(generateId, kind, input, current, options)
	return { data: prepared.data, mapPath: prepared.remap }
}

function prepare(engine: FileNativePersistence, kind: SemanticResourceKind, input: unknown, current: StoredResource | undefined): Prepared {
	const prepared = prepareWith(() => engine.generateId(), kind, input, current, {})
	return {
		data: prepared.data,
		write: async (run) => {
			try { return await run() }
			catch (error) {
				if (!(error instanceof SemanticValidationError)) throw error
				throw new SemanticValidationError(error.message, error.diagnostics.map(item => ({ ...item, path: prepared.remap(item.path) })))
			}
		},
	}
}

/**
 * 配發內嵌節點的 ID、套用刪除和復原、檢查內容本身、正規化。`current` 是改寫前的資源（建立時是 undefined）。檢查在排序之前做，
 * 診斷的位置就是呼叫端寫的位置。
 */
function prepareWith(generateId: () => string, kind: SemanticResourceKind, input: unknown, current: Readonly<{ id: string; data: JsonObject }> | undefined, options: SemanticPrepareOptions): Readonly<{ data: JsonObject; remap: (path: string) => string }> {
	if (!isRecord(input)) throw new SemanticValidationError(`The ${kind} is not a JSON object.`, [{ code: 'semantic.invalid_value', path: '', message: 'A semantic node is a JSON object.' }])
	const data: Record<string, unknown> = { ...input }
	const field = EMBEDDED_FIELDS[kind]
	if (field && Array.isArray(data[field])) data[field] = embeddedFor(generateId, kind, field, data[field] as unknown[], current, options)
	const local = validateSemanticData(kind, options.ownId ?? current?.id ?? '', data)
	if (local.length > 0) throw new SemanticValidationError(`The ${kind} is not valid.`, local)
	// 已刪除的內嵌節點一律放在最後、依 ID 排序（D252）：不論是就地刪除、省略或原樣帶回，讀到的內容原樣寫回時位元組不變。
	// `embeddedOrigin[i]` 是正規化之後第 i 個節點在呼叫端寫的列表裡的位置（省略而保留的節點沒有位置）。
	let embeddedOrigin: readonly number[] = []
	if (field && Array.isArray(data[field])) {
		const nodes = data[field] as Record<string, unknown>[]
		const positions = nodes.map((_, index) => index)
		const live = positions.filter(index => nodes[index]!.deleted !== true)
		const deleted = positions.filter(index => nodes[index]!.deleted === true).sort((left, right) => String(nodes[left]!.id) < String(nodes[right]!.id) ? -1 : 1)
		embeddedOrigin = [...live, ...deleted]
		data[field] = embeddedOrigin.map(index => nodes[index]!)
	}
	// 關係目標排序，記下每個位置原本在哪裡。
	const orders = new Map<string, readonly number[]>()
	const sortAt = (path: string, holder: Record<string, unknown>, key: string): void => {
		const value = holder[key] as string[]
		const order = value.map((_, index) => index).sort((left, right) => value[left]! < value[right]! ? -1 : value[left]! > value[right]! ? 1 : left - right)
		holder[key] = order.map(index => value[index]!)
		orders.set(path, order)
	}
	for (const relation of ['motivates', 'demonstrates', 'constrains', 'derivedFrom']) {
		if (Array.isArray(data[relation])) sortAt(`/${relation}`, data, relation)
	}
	if (field && Array.isArray(data[field])) {
		data[field] = (data[field] as Record<string, unknown>[]).map((node, index) => {
			if (!Array.isArray(node.constrains)) return node
			const copy = { ...node }
			sortAt(`/${field}/${index}/constrains`, copy, 'constrains')
			return copy
		})
	}
	const inputLength = Array.isArray(input[field ?? '']) ? (input[field ?? ''] as unknown[]).length : 0
	const remap = (path: string): string => {
		const match = /^(.*)\/(\d+)$/u.exec(path)
		const order = match ? orders.get(match[1]!) : undefined
		const unsorted = order && match ? `${match[1]}/${order[Number(match[2])] ?? match[2]}` : path
		// 再把內嵌節點的位置換回呼叫端寫的列表；省略而保留的節點（位置超出呼叫端的列表）指向整個列表。
		const embedded = field ? new RegExp(`^/${field}/(\\d+)(/.*)?$`, 'u').exec(unsorted) : null
		if (!embedded) return unsorted
		const origin = embeddedOrigin[Number(embedded[1])]
		return origin === undefined || origin >= inputLength ? `/${field}` : `/${field}/${origin}${embedded[2] ?? ''}`
	}
	return { data: data as JsonObject, remap }
}

/** 內嵌節點的列表：配發新 ID、套用刪除和復原、保留省略的已刪除節點；違反規則時丟出 {@link SemanticValidationError}。 */
function embeddedFor(generateId: () => string, kind: SemanticResourceKind, field: 'rules' | 'clauses', items: readonly unknown[], current: Readonly<{ data: JsonObject }> | undefined, options: SemanticPrepareOptions): unknown[] {
	const previous = new Map<string, Record<string, unknown>>()
	for (const item of current && Array.isArray(current.data[field]) ? current.data[field] as unknown[] : []) {
		if (isRecord(item) && typeof item.id === 'string') previous.set(item.id, item)
	}
	const label = kind === 'feature' ? 'Rule' : 'Clause'
	const issues: Diagnostic[] = []
	const mentioned = new Set<string>()
	const result: unknown[] = items.map((item, index) => {
		if (!isRecord(item)) return item
		const at = (key: string) => jsonPointer(jsonPointer(jsonPointer('', field), index), key)
		const node: Record<string, unknown> = { ...item }
		if (node.id === undefined || (typeof node.id === 'string' && !previous.has(node.id) && options.carriedIds?.has(node.id) === true && !mentioned.has(node.id))) {
			// 新的節點：沒有 `id`，或帶著工具配發、帶過來的 ID（暫時代號、搬進來的節點）。
			if (node.deleted !== undefined) issues.push({ code: 'semantic.invalid_value', path: at('deleted'), message: `A new ${label} cannot be written as deleted.` })
			if (node.id === undefined) node.id = generateId()
			else mentioned.add(node.id)
		}
		else if (typeof node.id !== 'string' || !previous.has(node.id)) {
			issues.push(current
				? { code: 'semantic.unknown_node_id', path: at('id'), message: `${String(node.id)} is not a ${label} of this ${kind}; leave id out for a new one (IDs are assigned by the tool, D134).` }
				: { code: 'semantic.id_assigned_by_caller', path: at('id'), message: `A new ${kind} gets new ${field} IDs from the tool; leave id out (D134).` })
		}
		else {
			mentioned.add(node.id)
			if (Object.hasOwn(node, 'deleted')) {
				const kept = { ...previous.get(node.id), deleted: true }
				// `{ id, deleted: true }`，或原樣帶回已存的完整內容（`includeDeletedNodes` 讀到的節點寫回去）：都是「刪除、內容不變」。
				const onlyMarker = Object.keys(node).every(key => key === 'id' || key === 'deleted')
				if (node.deleted === true && (onlyMarker || canonicalJsonStringify(node) === canonicalJsonStringify(kept))) return kept
				if (node.deleted === true && previous.get(node.id)?.deleted === true && options.rewriteDeleted?.has(node.id) === true) return node
				issues.push({ code: 'semantic.invalid_value', path: at('deleted'), message: `Delete a ${label} with exactly { id, deleted: true }, or write back its stored content unchanged; a deleted ${label}'s content cannot change (D252).` })
			}
		}
		if (node.uiNotNeeded === false) delete node.uiNotNeeded
		// Clause 沒有 `definition`（D280），寫了 `false` 也照樣是不認得的欄位。
		if (kind === 'feature' && node.definition === false) delete node.definition
		return node
	})
	// 省略的節點：已刪除的照原樣保留在最後；沒有刪除的拒絕（刪除要明確，D252）。
	for (const [id, node] of previous) {
		if (mentioned.has(id) || options.movedOut?.has(id) === true) continue
		if (node.deleted === true) result.push(node)
		else issues.push({ code: 'semantic.embedded_node_omitted', path: jsonPointer('', field), message: `The ${label} ${id} is missing from ${field}; write { id, deleted: true } to delete it, or include it to keep it (D252).` })
	}
	if (issues.length > 0) throw new SemanticValidationError(`The ${kind}'s ${field} cannot be written as given.`, issues)
	return result
}
