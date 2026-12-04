import type { ResourceRevision } from '../../application/dto/revisions'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { PersistenceError } from '../../persistence/errors'
import { FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from './collections'
import { eventPathOf, replayEventPath, type EventPathLifecycle, type EventPathReplay } from './event-path'
import { defineLifecycleModel, readLifecycle, type LifecycleCheck, type LifecycleRead } from './lifecycle-check'
import { lifecycleViews, type LifecycleViewName, type LifecycleViews } from './lifecycle-lint'
import { readSemanticNode, type SemanticNodeRead, type SemanticSource } from './nodes'
import {
	EMBEDDED_FIELDS,
	LIFECYCLE_RESOURCE_KIND,
	SEMANTIC_RESOURCE_KINDS,
	type EmbeddedNodeKind,
	type LifecycleResourceKind,
	type SemanticNodeKind,
	type SemanticResourceKind,
	type SemanticStoredKind,
} from './schema'
import { hasTextRefSyntax, renderTextRefs, statementLabel, textRefIds, type TextRefRendering, type TextRefTarget } from './text-refs'

/**
 * 語意節點的聚焦讀取（P1-03；24 §1「另外提供幾個聚焦的讀取工具」，D67）：讀單一節點、大綱、搜尋。MCP 的讀取工具和 Workbench
 * 用的 HTTP 讀取（`src/server/semantic-http.ts`）共用這裡，都在變更集的唯讀檢視上讀（`ChangeSetReader`）。24 §1 的設計原則：
 * 從 Agent 的工作流程出發、考慮上下文大小和分頁，所以大綱只列出結構（ID、標題、關係、Rule 和 Clause 的 statement），完整內容
 * 用單一節點讀。
 *
 * - 已軟刪除的資源預設不列出（D58），已軟刪除的 Rule、Clause 也是（D252）；`includeDeleted` 時一起列出，帶 `deleted: true`。
 *   用 ID 讀單一節點時一律讀得到，帶 `deleted`（和儲存引擎讀已刪除的資源一樣）。
 * - 每個節點都附上所在資源的 revision：寫入時放進 `expectedRevisions`（Rule、Clause 用所在的 Feature、Contract）。
 * - 讀不懂的檔案（繞過服務的修改）只略過那一個，列在回應的 `diagnostics`（`semantic.unreadable_resource`，`path` 是 Workspace
 *   裡的路徑），不讓一個壞掉的檔案擋住整個讀取（D110）。
 * - **Lifecycle**（P1-17；24 §1 第 1 階段補充的讀取工具）：用 ID 讀到的 Lifecycle 附上 `lifecycle`（digest 和 `lifecycle-check.ts`
 *   的檢查結果：`define()` 的 warning、assertion 的結果、「檢查沒有完成」）；大綱在四種節點之後列出 Lifecycle（`kind: 'lifecycle'`，
 *   title 是主體的 title）；搜尋也找主體的 title、summary、事件的 title、狀態的敘述和 notes。24 §1 的其他檢視（可用事件表、折疊後的
 *   抽象圖、mermaid 狀態圖、錨點對照）是 P1-19、P1-18 的工作，之後加在用 ID 讀的回應裡。
 * - **Scenario 的 `eventPath`**（P1-21）：用 ID 讀到帶 `eventPath` 的 Scenario 時附上 `replay`（`event-path.ts` 的重放結果）。
 * - **`{{ref}}` 的顯示**（P1-05，21 §2〔共識：D250、D258、D259〕）：用 ID 讀到的 Rule、Clause（或 Feature、Contract 裡的 Rule、
 *   Clause）statement 有 `{{ref:` 時附上 `statements`（顯示文字和引用清單），`data.statement` 保留原文供寫回。大綱和搜尋只回原文：
 *   它們是找節點用的，要看換好的文字時用 ID 讀；大綱是分頁的，每頁都換要多讀一遍所有 Feature、Contract。
 */

/** 用 ID 讀得到的節點種類：六種語意節點和 Lifecycle。 */
export type SemanticReadKind = SemanticNodeKind | LifecycleResourceKind

/** 大綱依這個順序列出種類（四種語意節點，再來是 Lifecycle）。 */
export const OUTLINE_KINDS: readonly SemanticStoredKind[] = Object.freeze([...SEMANTIC_RESOURCE_KINDS, LIFECYCLE_RESOURCE_KIND])

type StoredRead = Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>

/** 所有 Lifecycle，逐一讀（不做 merifold 的檢查，大綱和搜尋用不到）；讀不懂的檔案略過，記進 `skipped`。 */
async function readLifecycles(source: SemanticSource, options: Readonly<{ includeDeleted?: boolean }>, skipped: Diagnostic[]): Promise<readonly StoredRead[]> {
	const result: StoredRead[] = []
	for (const id of await source.collection(LIFECYCLE_RESOURCE_KIND).ids()) {
		let read: StoredRead | undefined
		try { read = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			skipped.push({ code: 'semantic.unreadable_resource', path: `${LIFECYCLE_DIRECTORY}/${id}.json`, message: `This file cannot be read (${error.code}), so it was left out; it was changed outside specdesk.` })
			continue
		}
		if (read && (options.includeDeleted === true || !read.deleted)) result.push(read)
	}
	return result
}

/** 一種集合裡的語意節點，逐一讀；讀不懂的檔案略過，記進 `skipped`。 */
async function readEach<Kind extends SemanticResourceKind>(source: SemanticSource, kind: Kind, options: Readonly<{ includeDeleted?: boolean; includeDeletedNodes?: boolean }>, skipped: Diagnostic[]): Promise<readonly SemanticNodeRead<Kind>[]> {
	const result: SemanticNodeRead<Kind>[] = []
	for (const id of await source.collection(kind).ids()) {
		let read: SemanticNodeRead<Kind> | undefined
		try { read = await readSemanticNode(source, kind, id, options) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			skipped.push({ code: 'semantic.unreadable_resource', path: `${SEMANTIC_DIRECTORIES[kind]}/${id}.json`, message: `This file cannot be read (${error.code}), so it was left out; it was changed outside specdesk.` })
			continue
		}
		if (read && (options.includeDeleted === true || !read.deleted)) result.push(read)
	}
	return result
}

export const DEFAULT_OUTLINE_LIMIT = 100
export const MAX_OUTLINE_LIMIT = 500
export const DEFAULT_SEARCH_LIMIT = 50
export const MAX_SEARCH_LIMIT = 200

/** 節點所在的資源：寫入時 `expectedRevisions` 用它的 ID 和 revision。 */
export type SemanticResourceRef = Readonly<{ kind: SemanticStoredKind; id: string; revision: ResourceRevision; deleted: boolean; title: string }>

export type SemanticNodeView = Readonly<{
	node: Readonly<{ kind: SemanticReadKind; id: string; deleted: boolean; data: JsonObject }>
	resource: SemanticResourceRef
	/** 內容本身的檢查結果（只有繞過服務修改過的檔案才會有）；透過服務讀時也附上找的時候略過的、讀不懂的檔案（`semantic.unreadable_resource`）。 */
	diagnostics: readonly Diagnostic[]
	/** Lifecycle 才有：模型的 digest 和 merifold 的檢查結果（`lifecycle-check.ts`；D241 的建議性診斷在 `findings`）。 */
	lifecycle?: LifecycleCheck
	/**
	 * Lifecycle 才有、而且要求了檢視時才有（P1-19，`lifecycle-lint.ts`；11 §7.5、24 §1 讀取工具的檢視）：每個 member 的狀態圖、折疊後的
	 * 抽象圖、可用事件表。外殼或模型本身不合法（繞過服務的檔案）時不算。
	 */
	lifecycleViews?: LifecycleViews
	/**
	 * 帶 `eventPath` 的 Scenario 才有（P1-21，`event-path.ts`）：在目前的 Lifecycle 上從初始狀態重放的結果（走到的狀態、走不通的
	 * 位置或沒有重放的原因）、診斷（`findings`，位置是 `/eventPath/...`，等級和 `validate` 相同，已軟刪除的 Scenario 照 D257），以及
	 * 是否標「經過檢查」（`checked`）。
	 */
	replay?: EventPathReplay
	/**
	 * Rule、Clause 的 statement 裡有 `{{ref:` 時才有（P1-05，21 §2〔共識：D250、D258、D259〕，`text-refs.ts`）：每段 statement 的
	 * 顯示文字（標記換成目標 statement 的第一行，已刪除、不存在的加上標示，跳脫的 `\{{ref:` 換成字面文字）和它的引用（id、kind、
	 * label、deleted、missing）。`node` 是 Rule、Clause 的 ID，`path` 相對於 `node.data`。`node.data.statement` 保留原文，寫回時用它。
	 */
	statements?: readonly StatementDisplay[]
}>

export type StatementDisplay = Readonly<{ node: string; path: string } & TextRefRendering>

/**
 * Scenario 的 `eventPath` 在這個來源上的重放；Lifecycle 的檔案讀不懂時算不存在（D110）。已軟刪除的 Scenario 照 D257 降級、
 * 不標「經過檢查」，和 `validate` 的結果一致。
 */
async function scenarioReplay(source: SemanticSource, data: JsonObject, scenarioDeleted: boolean): Promise<EventPathReplay | undefined> {
	const eventPath = eventPathOf(data)
	if (!eventPath) return undefined
	let lifecycle: EventPathLifecycle
	try {
		const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(eventPath.lifecycleId)
		lifecycle = stored && { deleted: stored.deleted, model: stored.data.model }
	}
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		lifecycle = undefined
	}
	return replayEventPath(eventPath, lifecycle, { scenarioDeleted })
}

/**
 * 用 ID 讀一個節點（資源或 Rule、Clause）；找不到時 `view` 是 undefined。`diagnostics` 是找的時候略過的、讀不懂的檔案。這個 ID
 * 的資源檔案本身讀不懂時丟出 {@link SemanticReadError}（`semantic.unreadable_resource`）。
 */
export type SemanticNodeReadOptions = Readonly<{ includeDeletedNodes?: boolean; lifecycleViews?: readonly LifecycleViewName[] }>

export async function readSemanticNodeById(source: SemanticSource, id: string, options: SemanticNodeReadOptions = {}): Promise<Readonly<{ view?: SemanticNodeView; diagnostics: readonly Diagnostic[] }>> {
	const scanned: Diagnostic[] = []
	const owners = ownerScan(source, scanned)
	const found = await findNodeById(source, id, options, owners, scanned)
	if (!found.view) return found
	const statements = statementTexts(found.view.node.kind, found.view.node.data, found.view.node.id)
	if (statements.length === 0) return found
	const resolve = await textRefTargets(source, statements.flatMap(item => textRefIds(item.raw)), owners)
	const displayed = statements.map(({ node, path, raw }) => ({ node, path, ...renderTextRefs(raw, resolve) }))
	// 讀不懂、略過的 Feature、Contract 檔案只在有引用解析不到時才相關（目標可能在裡面）；和找節點時略過的合併、不重複。
	const missing = displayed.some(item => item.references.some(reference => reference.missing))
	return { view: { ...found.view, statements: displayed }, diagnostics: missing ? uniqueDiagnostics([...found.diagnostics, ...scanned]) : found.diagnostics }
}

function uniqueDiagnostics(list: readonly Diagnostic[]): readonly Diagnostic[] {
	const seen = new Set<string>()
	return list.filter((item) => {
		const key = `${item.code}\0${item.path}`
		if (seen.has(key)) return false
		seen.add(key)
		return true
	})
}

type OwnerKind = 'feature' | 'contract'
/** 所有 Feature、Contract（包括已刪除的資源和內嵌節點），每種只讀一次；讀不懂的檔案記進建立時給的清單一次。 */
type OwnerScan = (kind: OwnerKind) => Promise<readonly SemanticNodeRead<OwnerKind>[]>

function ownerScan(source: SemanticSource, skipped: Diagnostic[]): OwnerScan {
	const cache = new Map<OwnerKind, Promise<readonly SemanticNodeRead<OwnerKind>[]>>()
	return (kind) => {
		let found = cache.get(kind)
		if (!found) cache.set(kind, found = readEach(source, kind, { includeDeleted: true, includeDeletedNodes: true }, skipped))
		return found
	}
}

/** 節點內容裡有 `{{ref:` 的 statement（Rule、Clause 本身，或 Feature、Contract 裡讀到的 Rule、Clause），位置相對於節點。 */
function statementTexts(kind: SemanticReadKind, data: JsonObject, id: string): readonly Readonly<{ node: string; path: string; raw: string }>[] {
	if (kind === 'rule' || kind === 'clause') return typeof data.statement === 'string' && hasTextRefSyntax(data.statement) ? [{ node: id, path: '/statement', raw: data.statement }] : []
	const field = kind === 'feature' || kind === 'contract' ? EMBEDDED_FIELDS[kind]! : undefined
	const list = field === undefined ? undefined : data[field]
	if (!Array.isArray(list)) return []
	return list.flatMap((item, position) => isRecord(item) && typeof item.id === 'string' && typeof item.statement === 'string' && hasTextRefSyntax(item.statement) ? [{ node: item.id, path: `/${field}/${position}/statement`, raw: item.statement }] : [])
}

/** 種類不對的目標最多讀幾個檔案來取 label（超過的用 ID）；只有繞過服務的檔案才可能超過（寫入時一段 statement 最多 100 個引用）。 */
export const MAX_TEXT_REF_LABEL_READS = 200

/**
 * 引用目標的顯示內容（D258）：
 * - Rule、Clause 用 statement 的第一行；同一個 ID 有好幾份時（D255）優先用沒有刪除的那一份。Feature、Contract 共用 {@link OwnerScan}，
 *   找節點時已經讀過就不再讀。讀不懂的檔案裡的節點算不存在。
 * - 種類不對的目標（validate 會報 error）：每個集合（語意節點、Lifecycle、範例資料）和 Asset 各列一次 ID，認出種類，label 是資源的
 *   title（Lifecycle 是主體的 title，範例資料、Asset 是名稱），沒有或讀不懂時用 ID。這樣解析不到的 ID 不必逐一讀檔。
 */
async function textRefTargets(source: SemanticSource, ids: readonly string[], owners: OwnerScan): Promise<(id: string) => TextRefTarget | undefined> {
	const targets = new Map<string, TextRefTarget>()
	const wanted = new Set(ids)
	if (wanted.size === 0) return () => undefined
	for (const kind of ['feature', 'contract'] as const) {
		const nodeKind: EmbeddedNodeKind = kind === 'feature' ? 'rule' : 'clause'
		for (const owner of await owners(kind)) {
			const list = owner.data[EMBEDDED_FIELDS[kind] as keyof typeof owner.data]
			for (const node of (Array.isArray(list) ? list as unknown[] : [])) {
				if (!isRecord(node) || typeof node.id !== 'string' || !wanted.has(node.id)) continue
				const target = { kind: nodeKind, label: statementLabel(typeof node.statement === 'string' ? node.statement : ''), deleted: node.deleted === true || owner.deleted }
				const known = targets.get(node.id)
				if (!known || (known.deleted && !target.deleted)) targets.set(node.id, target)
			}
		}
	}
	const remaining = new Set([...wanted].filter(id => !targets.has(id)))
	if (remaining.size === 0) return id => targets.get(id)
	const hits: { id: string; kind: string }[] = []
	for (const kind of [...OUTLINE_KINDS, FIXTURE_RESOURCE_KIND]) {
		for (const id of await source.collection(kind).ids()) {
			if (remaining.delete(id)) hits.push({ id, kind })
		}
	}
	if (source.assets && remaining.size > 0) {
		for (const id of await source.assets.ids()) {
			if (remaining.delete(id)) hits.push({ id, kind: ASSET_RESOURCE_KIND })
		}
	}
	for (const [index, { id, kind }] of hits.entries()) {
		let target: TextRefTarget = { kind, label: id, deleted: false }
		if (index < MAX_TEXT_REF_LABEL_READS) {
			try {
				if (kind === ASSET_RESOURCE_KIND) {
					const asset = await source.assets!.read(id)
					if (asset) target = { kind, label: asset.metadata.name || id, deleted: asset.deleted }
				}
				else {
					const read = await source.collection(kind).read(id)
					if (read) target = { kind, label: labelOf(kind, read.data) || id, deleted: read.deleted }
				}
			}
			catch (error) {
				if (!(error instanceof PersistenceError)) throw error
			}
		}
		targets.set(id, target)
	}
	return id => targets.get(id)
}

/** 種類不對的目標的 label：語意節點的 title、Lifecycle 主體的 title、範例資料的名稱。 */
function labelOf(kind: string, data: JsonObject): string {
	if (kind === FIXTURE_RESOURCE_KIND) return typeof data.name === 'string' ? data.name : ''
	return titleOf(kind as SemanticStoredKind, data)
}

/** `owners` 和 `scanned` 和顯示共用（Feature、Contract 只讀一次）；回傳的 `diagnostics` 是找內嵌節點時略過的、讀不懂的檔案。 */
async function findNodeById(source: SemanticSource, id: string, options: SemanticNodeReadOptions, owners: OwnerScan, scanned: readonly Diagnostic[]): Promise<Readonly<{ view?: SemanticNodeView; diagnostics: readonly Diagnostic[] }>> {
	const skipped: Diagnostic[] = []
	if (!isUuidV7(id)) return { diagnostics: skipped }
	for (const kind of SEMANTIC_RESOURCE_KINDS) {
		let read: SemanticNodeRead<typeof kind> | undefined
		try { read = await readSemanticNode(source, kind, id, options) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			throw new SemanticReadError('semantic.unreadable_resource', `The ${kind} ${id} cannot be read (${error.code}); it was changed outside specdesk.`)
		}
		if (read) {
			const replay = kind === 'scenario' ? await scenarioReplay(source, read.data, read.deleted) : undefined
			return { view: { node: { kind, id, deleted: read.deleted, data: read.data }, resource: refOf(kind, read), diagnostics: read.diagnostics, ...(replay ? { replay } : {}) }, diagnostics: skipped }
		}
	}
	let lifecycle: LifecycleRead | undefined
	try { lifecycle = await readLifecycle(source, id) }
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		throw new SemanticReadError('semantic.unreadable_resource', `The lifecycle ${id} cannot be read (${error.code}); it was changed outside specdesk.`)
	}
	if (lifecycle) {
		// 外殼和模型本身不合法（繞過服務的修改）時，和其他節點一樣列在 `diagnostics`；建議性診斷只在 `lifecycle.findings`。
		const invalid = lifecycle.check.findings.filter(item => item.level === 'invalid').map(item => ({ code: item.code, path: item.path, message: item.message }))
		const views = options.lifecycleViews !== undefined && options.lifecycleViews.length > 0 && lifecycle.check.status !== 'invalid'
			? lifecycleViews(lifecycle.data, defineLifecycleModel(lifecycle.data.model), options.lifecycleViews)
			: undefined
		return { view: { node: { kind: LIFECYCLE_RESOURCE_KIND, id, deleted: lifecycle.deleted, data: lifecycle.data }, resource: refOf(LIFECYCLE_RESOURCE_KIND, lifecycle), diagnostics: invalid, lifecycle: lifecycle.check, ...(views ? { lifecycleViews: views } : {}) }, diagnostics: skipped }
	}
	for (const kind of ['feature', 'contract'] as const) {
		for (const owner of await owners(kind)) {
			const field = EMBEDDED_FIELDS[kind]!
			const list = owner.data[field as keyof typeof owner.data]
			const position = Array.isArray(list) ? list.findIndex(item => isRecord(item) && item.id === id) : -1
			if (position < 0 || !Array.isArray(list)) continue
			const { id: _id, deleted, ...data } = list[position] as JsonObject
			void _id
			const prefix = `/${field}/${position}`
			return {
				view: {
					node: { kind: kind === 'feature' ? 'rule' : 'clause', id, deleted: deleted === true, data },
					resource: refOf(kind, owner),
					diagnostics: owner.diagnostics.filter(item => item.path === prefix || item.path.startsWith(`${prefix}/`)).map(item => ({ ...item, path: item.path.slice(prefix.length) })),
				},
				diagnostics: [...scanned],
			}
		}
	}
	return { diagnostics: [...scanned] }
}

export type OutlineEmbedded = Readonly<{ id: string; kind: EmbeddedNodeKind; statement: string; deleted?: true; constrains?: readonly string[]; uiNotNeeded?: true; definition?: true }>

export type OutlineEntry = Readonly<{
	kind: SemanticStoredKind
	id: string
	revision: ResourceRevision
	deleted?: true
	title: string
	motivates?: readonly string[]
	demonstrates?: readonly string[]
	constrains?: readonly string[]
	rules?: readonly OutlineEmbedded[]
	clauses?: readonly OutlineEmbedded[]
}>

/** `diagnostics`：讀不懂、所以略過的檔案。 */
export type SemanticOutline = Readonly<{ entries: readonly OutlineEntry[]; nextCursor?: string; diagnostics: readonly Diagnostic[] }>

export type OutlineOptions = Readonly<{ kinds?: readonly SemanticStoredKind[]; includeDeleted?: boolean; cursor?: string; limit?: number }>

/**
 * 大綱：依種類（Story、Feature、Contract、Scenario、Lifecycle）再依 ID 排列。`cursor` 是上一頁的 `nextCursor`（`<種類>:<ID>`），從它之後
 * 接著列；頁和頁之間不保證是同一個版本（每一筆都帶 revision，寫入時照樣比對）。
 */
export async function semanticOutline(source: SemanticSource, options: OutlineOptions = {}): Promise<SemanticOutline> {
	const kinds = OUTLINE_KINDS.filter(kind => !options.kinds || options.kinds.includes(kind))
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_OUTLINE_LIMIT, 1), MAX_OUTLINE_LIMIT)
	const after = parseCursor(options.cursor)
	const entries: OutlineEntry[] = []
	const skipped: Diagnostic[] = []
	for (const kind of kinds) {
		if (after && OUTLINE_KINDS.indexOf(kind) < OUTLINE_KINDS.indexOf(after.kind)) continue
		const reads = kind === LIFECYCLE_RESOURCE_KIND
			? await readLifecycles(source, { includeDeleted: options.includeDeleted === true }, skipped)
			: await readEach(source, kind, { includeDeleted: options.includeDeleted === true, includeDeletedNodes: options.includeDeleted === true }, skipped)
		for (const read of reads) {
			if (after && kind === after.kind && read.id <= after.id) continue
			if (entries.length === limit) return { entries, nextCursor: `${entries.at(-1)!.kind}:${entries.at(-1)!.id}`, diagnostics: skipped }
			entries.push(outlineEntry(kind, read))
		}
	}
	return { entries, diagnostics: skipped }
}

/** 游標格式不對時丟出 {@link SemanticReadError}。 */
function parseCursor(cursor: string | undefined): Readonly<{ kind: SemanticStoredKind; id: string }> | undefined {
	if (cursor === undefined) return undefined
	const [kind, id, ...rest] = cursor.split(':')
	if (rest.length > 0 || !(OUTLINE_KINDS as readonly string[]).includes(kind ?? '') || !isUuidV7(id))
		throw new SemanticReadError('semantic.invalid_cursor', 'cursor is the nextCursor of the previous page.')
	return { kind: kind as SemanticStoredKind, id: id! }
}

function outlineEntry(kind: SemanticStoredKind, read: Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>): OutlineEntry {
	const data = read.data as Record<string, unknown>
	const ids = (value: unknown): readonly string[] | undefined => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
	const embedded = (value: unknown, nodeKind: EmbeddedNodeKind): readonly OutlineEmbedded[] => (Array.isArray(value) ? value : []).filter(isRecord).map(node => ({
		id: String(node.id),
		kind: nodeKind,
		statement: typeof node.statement === 'string' ? node.statement : '',
		...(node.deleted === true ? { deleted: true as const } : {}),
		...(ids(node.constrains) ? { constrains: ids(node.constrains)! } : {}),
		...(node.uiNotNeeded === true ? { uiNotNeeded: true as const } : {}),
		...(node.definition === true ? { definition: true as const } : {}),
	}))
	return {
		kind,
		id: read.id,
		revision: read.revision,
		...(read.deleted ? { deleted: true as const } : {}),
		title: titleOf(kind, read.data),
		...(kind === 'story' ? { motivates: ids(data.motivates) ?? [] } : {}),
		...(kind === 'scenario' ? { demonstrates: ids(data.demonstrates) ?? [] } : {}),
		...(kind === 'contract' ? { constrains: ids(data.constrains) ?? [] } : {}),
		...(kind === 'feature' ? { rules: embedded(data.rules, 'rule') } : {}),
		...(kind === 'contract' ? { clauses: embedded(data.clauses, 'clause') } : {}),
	}
}

export type SearchMatch = Readonly<{
	kind: SemanticReadKind
	id: string
	/** 資源的 title（Lifecycle 是主體的 title），或 Rule、Clause 的 statement。 */
	label: string
	/** 符合的欄位（JSON pointer，相對於節點）。 */
	fields: readonly string[]
	resource: SemanticResourceRef
}>

/** `diagnostics`：讀不懂、所以略過的檔案。 */
export type SemanticSearch = Readonly<{ matches: readonly SearchMatch[]; truncated: boolean; diagnostics: readonly Diagnostic[] }>

export type SearchOptions = Readonly<{ query: string; kinds?: readonly SemanticReadKind[]; limit?: number }>

/**
 * 在節點的文字欄位裡找子字串（不分大小寫）：title、summary、actor、goal、value、statement、步驟文字、notes；Lifecycle 是主體的
 * title、summary、事件的 title、狀態的敘述和 notes（`fields` 是 `/subject/title`、`/events/<事件>/title`、`/states/<key>/narrative`
 * 這類位置）。不列出已軟刪除的
 * 資源和內嵌節點（D58、D252）。結果依種類、ID 排列，超過 `limit` 時 `truncated`。
 */
export async function searchSemanticNodes(source: SemanticSource, options: SearchOptions): Promise<SemanticSearch> {
	const needle = options.query.toLowerCase()
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT)
	const wanted = (kind: SemanticReadKind) => !options.kinds || options.kinds.includes(kind)
	const matches: SearchMatch[] = []
	const skipped: Diagnostic[] = []
	let truncated = false
	const push = (match: SearchMatch): boolean => {
		if (matches.length === limit) {
			truncated = true
			return false
		}
		matches.push(match)
		return true
	}
	for (const kind of SEMANTIC_RESOURCE_KINDS) {
		const embeddedKind: EmbeddedNodeKind | undefined = kind === 'feature' ? 'rule' : kind === 'contract' ? 'clause' : undefined
		if (!wanted(kind) && !(embeddedKind && wanted(embeddedKind))) continue
		for (const read of await readEach(source, kind, {}, skipped)) {
			const resource = refOf(kind, read)
			const data = read.data as Record<string, unknown>
			if (wanted(kind)) {
				const fields = textFields(data, needle, ['title', 'summary', 'actor', 'goal', 'value', 'notes'])
				if (Array.isArray(data.steps)) {
					for (const [index, step] of data.steps.entries()) {
						if (isRecord(step) && typeof step.text === 'string' && step.text.toLowerCase().includes(needle)) fields.push(`/steps/${index}/text`)
					}
				}
				if (fields.length > 0 && !push({ kind, id: read.id, label: resource.title, fields, resource })) return { matches, truncated, diagnostics: skipped }
			}
			if (embeddedKind && wanted(embeddedKind)) {
				const list = data[EMBEDDED_FIELDS[kind]!]
				for (const node of (Array.isArray(list) ? list : []).filter(isRecord)) {
					const fields = textFields(node, needle, ['statement', 'notes'])
					if (fields.length > 0 && !push({ kind: embeddedKind, id: String(node.id), label: String(node.statement), fields, resource })) return { matches, truncated, diagnostics: skipped }
				}
			}
		}
	}
	if (wanted(LIFECYCLE_RESOURCE_KIND)) {
		for (const read of await readLifecycles(source, {}, skipped)) {
			const fields = lifecycleTextFields(read.data, needle)
			const resource = refOf(LIFECYCLE_RESOURCE_KIND, read)
			if (fields.length > 0 && !push({ kind: LIFECYCLE_RESOURCE_KIND, id: read.id, label: resource.title, fields, resource })) return { matches, truncated, diagnostics: skipped }
		}
	}
	return { matches, truncated, diagnostics: skipped }
}

/** Lifecycle 外殼裡符合的文字欄位。 */
function lifecycleTextFields(data: JsonObject, needle: string): string[] {
	const fields: string[] = []
	const hit = (value: unknown) => typeof value === 'string' && value.toLowerCase().includes(needle)
	if (isRecord(data.subject)) {
		for (const key of ['title', 'summary']) if (hit(data.subject[key])) fields.push(`/subject/${key}`)
	}
	for (const [event, entry] of Object.entries(isRecord(data.events) ? data.events : {})) {
		if (isRecord(entry) && hit(entry.title)) fields.push(jsonPointer(jsonPointer('/events', event), 'title'))
	}
	for (const [key, entry] of Object.entries(isRecord(data.states) ? data.states : {})) {
		if (isRecord(entry) && hit(entry.narrative)) fields.push(jsonPointer(jsonPointer('/states', key), 'narrative'))
	}
	if (hit(data.notes)) fields.push('/notes')
	return fields
}

/** 資源的 title：語意節點的 `title`，Lifecycle 的 `subject.title`。 */
function titleOf(kind: SemanticStoredKind, data: JsonObject): string {
	const holder = kind === LIFECYCLE_RESOURCE_KIND ? data.subject : data
	return isRecord(holder) && typeof holder.title === 'string' ? holder.title : ''
}

function textFields(value: Readonly<Record<string, unknown>>, needle: string, keys: readonly string[]): string[] {
	return keys.filter(key => typeof value[key] === 'string' && (value[key] as string).toLowerCase().includes(needle)).map(key => `/${key}`)
}

function refOf(kind: SemanticStoredKind, read: Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>): SemanticResourceRef {
	return { kind, id: read.id, revision: read.revision, deleted: read.deleted, title: titleOf(kind, read.data) }
}

/** 讀取的參數不對。 */
export class SemanticReadError extends Error {
	readonly code: 'semantic.invalid_cursor' | 'semantic.node_not_found' | 'semantic.unreadable_resource'

	constructor(code: SemanticReadError['code'], message: string) {
		super(message)
		this.name = 'SemanticReadError'
		this.code = code
	}
}
