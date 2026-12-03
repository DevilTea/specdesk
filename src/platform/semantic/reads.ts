import type { ResourceRevision } from '../../application/dto/revisions'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { listSemanticNodes, readSemanticNode, type SemanticSource } from './nodes'
import { EMBEDDED_FIELDS, SEMANTIC_RESOURCE_KINDS, type EmbeddedNodeKind, type SemanticNodeKind, type SemanticResourceKind } from './schema'

/**
 * 語意節點的聚焦讀取（P1-03；24 §1「另外提供幾個聚焦的讀取工具」，D67）：讀單一節點、大綱、搜尋。MCP 的讀取工具和 Workbench
 * 用的 HTTP 讀取（`src/server/semantic-http.ts`）共用這裡，都在變更集的唯讀檢視上讀（`ChangeSetReader`）。24 §1 的設計原則：
 * 從 Agent 的工作流程出發、考慮上下文大小和分頁，所以大綱只列出結構（ID、標題、關係、Rule 和 Clause 的 statement），完整內容
 * 用單一節點讀。
 *
 * - 已軟刪除的資源預設不列出（D58），已軟刪除的 Rule、Clause 也是（D252）；`includeDeleted` 時一起列出，帶 `deleted: true`。
 *   用 ID 讀單一節點時一律讀得到，帶 `deleted`（和儲存引擎讀已刪除的資源一樣）。
 * - 每個節點都附上所在資源的 revision：寫入時放進 `expectedRevisions`（Rule、Clause 用所在的 Feature、Contract）。
 */

export const DEFAULT_OUTLINE_LIMIT = 100
export const MAX_OUTLINE_LIMIT = 500
export const DEFAULT_SEARCH_LIMIT = 50
export const MAX_SEARCH_LIMIT = 200

/** 節點所在的資源：寫入時 `expectedRevisions` 用它的 ID 和 revision。 */
export type SemanticResourceRef = Readonly<{ kind: SemanticResourceKind; id: string; revision: ResourceRevision; deleted: boolean; title: string }>

export type SemanticNodeView = Readonly<{
	node: Readonly<{ kind: SemanticNodeKind; id: string; deleted: boolean; data: JsonObject }>
	resource: SemanticResourceRef
	/** 內容本身的檢查結果（只有繞過服務修改過的檔案才會有）。 */
	diagnostics: readonly Diagnostic[]
}>

/** 用 ID 讀一個節點（資源或 Rule、Clause）；找不到時是 undefined。 */
export async function readSemanticNodeById(source: SemanticSource, id: string, options: Readonly<{ includeDeletedNodes?: boolean }> = {}): Promise<SemanticNodeView | undefined> {
	if (!isUuidV7(id)) return undefined
	for (const kind of SEMANTIC_RESOURCE_KINDS) {
		const read = await readSemanticNode(source, kind, id, options)
		if (read) return { node: { kind, id, deleted: read.deleted, data: read.data }, resource: refOf(kind, read), diagnostics: read.diagnostics }
	}
	for (const kind of ['feature', 'contract'] as const) {
		for (const owner of await listSemanticNodes(source, kind, { includeDeleted: true, includeDeletedNodes: true })) {
			const field = EMBEDDED_FIELDS[kind]!
			const list = owner.data[field as keyof typeof owner.data]
			const position = Array.isArray(list) ? list.findIndex(item => isRecord(item) && item.id === id) : -1
			if (position < 0 || !Array.isArray(list)) continue
			const { id: _id, deleted, ...data } = list[position] as JsonObject
			void _id
			const prefix = `/${field}/${position}`
			return {
				node: { kind: kind === 'feature' ? 'rule' : 'clause', id, deleted: deleted === true, data },
				resource: refOf(kind, owner),
				diagnostics: owner.diagnostics.filter(item => item.path === prefix || item.path.startsWith(`${prefix}/`)).map(item => ({ ...item, path: item.path.slice(prefix.length) })),
			}
		}
	}
	return undefined
}

export type OutlineEmbedded = Readonly<{ id: string; kind: EmbeddedNodeKind; statement: string; deleted?: true; constrains?: readonly string[]; uiNotNeeded?: true }>

export type OutlineEntry = Readonly<{
	kind: SemanticResourceKind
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

export type SemanticOutline = Readonly<{ entries: readonly OutlineEntry[]; nextCursor?: string }>

export type OutlineOptions = Readonly<{ kinds?: readonly SemanticResourceKind[]; includeDeleted?: boolean; cursor?: string; limit?: number }>

/**
 * 大綱：依種類（Story、Feature、Contract、Scenario）再依 ID 排列。`cursor` 是上一頁的 `nextCursor`（`<種類>:<ID>`），從它之後
 * 接著列；頁和頁之間不保證是同一個版本（每一筆都帶 revision，寫入時照樣比對）。
 */
export async function semanticOutline(source: SemanticSource, options: OutlineOptions = {}): Promise<SemanticOutline> {
	const kinds = SEMANTIC_RESOURCE_KINDS.filter(kind => !options.kinds || options.kinds.includes(kind))
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_OUTLINE_LIMIT, 1), MAX_OUTLINE_LIMIT)
	const after = parseCursor(options.cursor)
	const entries: OutlineEntry[] = []
	for (const kind of kinds) {
		if (after && SEMANTIC_RESOURCE_KINDS.indexOf(kind) < SEMANTIC_RESOURCE_KINDS.indexOf(after.kind)) continue
		for (const read of await listSemanticNodes(source, kind, { includeDeleted: options.includeDeleted === true, includeDeletedNodes: options.includeDeleted === true })) {
			if (after && kind === after.kind && read.id <= after.id) continue
			if (entries.length === limit) return { entries, nextCursor: `${entries.at(-1)!.kind}:${entries.at(-1)!.id}` }
			entries.push(outlineEntry(kind, read))
		}
	}
	return { entries }
}

/** 游標格式不對時丟出 {@link SemanticReadError}。 */
function parseCursor(cursor: string | undefined): Readonly<{ kind: SemanticResourceKind; id: string }> | undefined {
	if (cursor === undefined) return undefined
	const [kind, id, ...rest] = cursor.split(':')
	if (rest.length > 0 || !(SEMANTIC_RESOURCE_KINDS as readonly string[]).includes(kind ?? '') || !isUuidV7(id))
		throw new SemanticReadError('semantic.invalid_cursor', 'cursor is the nextCursor of the previous page.')
	return { kind: kind as SemanticResourceKind, id: id! }
}

function outlineEntry(kind: SemanticResourceKind, read: Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>): OutlineEntry {
	const data = read.data as Record<string, unknown>
	const ids = (value: unknown): readonly string[] | undefined => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
	const embedded = (value: unknown, nodeKind: EmbeddedNodeKind): readonly OutlineEmbedded[] => (Array.isArray(value) ? value : []).filter(isRecord).map(node => ({
		id: String(node.id),
		kind: nodeKind,
		statement: typeof node.statement === 'string' ? node.statement : '',
		...(node.deleted === true ? { deleted: true as const } : {}),
		...(ids(node.constrains) ? { constrains: ids(node.constrains)! } : {}),
		...(node.uiNotNeeded === true ? { uiNotNeeded: true as const } : {}),
	}))
	return {
		kind,
		id: read.id,
		revision: read.revision,
		...(read.deleted ? { deleted: true as const } : {}),
		title: typeof data.title === 'string' ? data.title : '',
		...(kind === 'story' ? { motivates: ids(data.motivates) ?? [] } : {}),
		...(kind === 'scenario' ? { demonstrates: ids(data.demonstrates) ?? [] } : {}),
		...(kind === 'contract' ? { constrains: ids(data.constrains) ?? [] } : {}),
		...(kind === 'feature' ? { rules: embedded(data.rules, 'rule') } : {}),
		...(kind === 'contract' ? { clauses: embedded(data.clauses, 'clause') } : {}),
	}
}

export type SearchMatch = Readonly<{
	kind: SemanticNodeKind
	id: string
	/** 資源的 title，或 Rule、Clause 的 statement。 */
	label: string
	/** 符合的欄位（JSON pointer，相對於節點）。 */
	fields: readonly string[]
	resource: SemanticResourceRef
}>

export type SemanticSearch = Readonly<{ matches: readonly SearchMatch[]; truncated: boolean }>

export type SearchOptions = Readonly<{ query: string; kinds?: readonly SemanticNodeKind[]; limit?: number }>

/**
 * 在節點的文字欄位裡找子字串（不分大小寫）：title、summary、actor、goal、value、statement、步驟文字、notes。不列出已軟刪除的
 * 資源和內嵌節點（D58、D252）。結果依種類、ID 排列，超過 `limit` 時 `truncated`。
 */
export async function searchSemanticNodes(source: SemanticSource, options: SearchOptions): Promise<SemanticSearch> {
	const needle = options.query.toLowerCase()
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT)
	const wanted = (kind: SemanticNodeKind) => !options.kinds || options.kinds.includes(kind)
	const matches: SearchMatch[] = []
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
		for (const read of await listSemanticNodes(source, kind)) {
			const resource = refOf(kind, read)
			const data = read.data as Record<string, unknown>
			if (wanted(kind)) {
				const fields = textFields(data, needle, ['title', 'summary', 'actor', 'goal', 'value', 'notes'])
				if (Array.isArray(data.steps)) {
					for (const [index, step] of data.steps.entries()) {
						if (isRecord(step) && typeof step.text === 'string' && step.text.toLowerCase().includes(needle)) fields.push(`/steps/${index}/text`)
					}
				}
				if (fields.length > 0 && !push({ kind, id: read.id, label: resource.title, fields, resource })) return { matches, truncated }
			}
			if (embeddedKind && wanted(embeddedKind)) {
				const list = data[EMBEDDED_FIELDS[kind]!]
				for (const node of (Array.isArray(list) ? list : []).filter(isRecord)) {
					const fields = textFields(node, needle, ['statement', 'notes'])
					if (fields.length > 0 && !push({ kind: embeddedKind, id: String(node.id), label: String(node.statement), fields, resource })) return { matches, truncated }
				}
			}
		}
	}
	return { matches, truncated }
}

function textFields(value: Readonly<Record<string, unknown>>, needle: string, keys: readonly string[]): string[] {
	return keys.filter(key => typeof value[key] === 'string' && (value[key] as string).toLowerCase().includes(needle)).map(key => `/${key}`)
}

function refOf(kind: SemanticResourceKind, read: Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>): SemanticResourceRef {
	return { kind, id: read.id, revision: read.revision, deleted: read.deleted, title: typeof read.data.title === 'string' ? read.data.title : '' }
}

/** 讀取的參數不對。 */
export class SemanticReadError extends Error {
	readonly code: 'semantic.invalid_cursor' | 'semantic.node_not_found'

	constructor(code: SemanticReadError['code'], message: string) {
		super(message)
		this.name = 'SemanticReadError'
		this.code = code
	}
}
