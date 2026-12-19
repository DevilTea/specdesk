import type { ResourceRevision } from '../../application/dto/revisions'
import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic, JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence, StoredResource } from '../../persistence/file-native'
import type { ProjectActor } from '../../platform/projects/service'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from '../../platform/semantic/collections'
import { DERIVED_FROM_FIELD, LIFECYCLE_RESOURCE_KIND, SEMANTIC_RESOURCE_KINDS, type SemanticStoredKind } from '../../platform/semantic/schema'
import { TOPIC_DIRECTORY, TOPIC_RESOURCE_KIND, TopicValidationError, topicAssetRefs, type TopicStatus } from '../../platform/topics/topic'
import type { AssetReferenceSource } from './assets'
import { readContentAt, sourceLabel, type BranchContentReader, type ContentAt, type ContentReader } from './branch-reader'
import type { ChangeSetService, ChangeSetView, WriteContext } from './change-sets'

/**
 * 主題的服務（P1-09；10 §2–§4、24 §1「主題的寫入工具」；D63、D64、D58、D130、D143、D230）。
 *
 * - **寫入**（建立、修改、軟刪除、復原）都在變更集裡，透過變更集服務的 `write`，分類 `topic`：權限照實際寫到的資源判斷
 *   （`topic.write`）、作者記成 `topic`、核准照 `topic` 分類的規則，預設 0 位（22 §1.1、§2.1、D143）。D9：寫入只有 MCP 工具
 *   （`src/mcp/tools.ts`），沒有 HTTP 路由；24 §1 把主題的寫入列成自己的一組工具，只有 `topic.write` 的 token 也列得出來。
 * - **內容檢查**在儲存引擎的集合裡（`src/platform/topics/topic.ts`），不通過時整次寫入不算，回 `topic.invalid` 和每一項診斷。
 * - **建立**：`status` 沒帶時是 `active`（進行中）。狀態由 Agent 設定（10 §3）：封存、取消封存都是修改 `status`。
 * - **修改**：沒帶的欄位沿用目前的內容；選填的 `summary`、`userStories`、`links`、`references` 帶 `null` 是拿掉。修改、軟刪除、復原都要帶讀到的
 *   `expectedRevision`。D230：衝突中的主題在 worktree 裡是目標分支的版本，沒帶或帶我方的舊 revision 都回衝突的說明。
 * - **讀取**：所有成員都能讀（D122）。列表不含想法簡述和草稿（可能很長），已軟刪除的預設不列出（D58），可以只列某個狀態；讀一個時
 *   附上完整內容，以及用 `derivedFrom` 指向它的語意節點（10 §4；已軟刪除的不列）。
 */

export type TopicErrorCode =
	| 'topic.invalid_input'
	| 'topic.invalid'
	| 'topic.not_found'
	| 'topic.deleted'
	| 'topic.not_deleted'
	| 'topic.revision_conflict'
	| 'topic.unreadable'

export const TOPIC_ERROR_HTTP_STATUS: Readonly<Record<TopicErrorCode, number>> = Object.freeze({
	'topic.invalid_input': 400,
	'topic.invalid': 400,
	'topic.not_found': 404,
	'topic.deleted': 409,
	'topic.not_deleted': 409,
	'topic.revision_conflict': 409,
	'topic.unreadable': 422,
})

export class TopicError extends Error {
	readonly code: TopicErrorCode
	readonly diagnostics: readonly Diagnostic[]

	constructor(code: TopicErrorCode, message: string, diagnostics: readonly Diagnostic[] = []) {
		super(message)
		this.name = 'TopicError'
		this.code = code
		this.diagnostics = diagnostics.length > 0 ? diagnostics : [{ code, path: '/', message }]
	}
}

/** 列表裡的一個主題（不含想法簡述和草稿）。 */
export type TopicView = Readonly<{ id: string; title: string; status: string; revision: string; deleted: boolean }>

/** 讀一個主題：完整內容和用 `derivedFrom` 指向它的語意節點。 */
export type TopicRead = Readonly<{
	topic: TopicView & Readonly<{ summary?: string; userStories?: readonly string[]; links?: readonly string[]; references?: readonly string[] }>
	/** 用 `derivedFrom` 指向它的語意節點（沒有軟刪除的），`path` 是那個檔案裡的 JSON pointer。 */
	derivedBy: readonly Readonly<{ kind: SemanticStoredKind; id: string; file: string; path: string }>[]
	/** 找引用時略過的、讀不懂的檔案（`path` 是 Workspace 裡的路徑）。 */
	diagnostics: readonly Diagnostic[]
}>

export type TopicWriteOutcome = Readonly<{ written: boolean; changeSet: ChangeSetView; topic: TopicView }>

export type TopicContentInput = Readonly<{ title?: unknown; summary?: unknown; userStories?: unknown; links?: unknown; references?: unknown; status?: unknown }>
export type TopicUpdateInput = TopicContentInput & Readonly<{ expectedRevision?: unknown }>
export type TopicRevisionInput = Readonly<{ expectedRevision?: unknown }>
export type TopicListOptions = Readonly<{ includeDeleted?: boolean; status?: TopicStatus }>

export type TopicService = Readonly<{
	create(idOrSlug: string, changeSetId: string, input: TopicContentInput, actor: ProjectActor): Promise<TopicWriteOutcome>
	update(idOrSlug: string, changeSetId: string, topicId: string, input: TopicUpdateInput, actor: ProjectActor): Promise<TopicWriteOutcome>
	remove(idOrSlug: string, changeSetId: string, topicId: string, input: TopicRevisionInput, actor: ProjectActor): Promise<TopicWriteOutcome>
	restore(idOrSlug: string, changeSetId: string, topicId: string, input: TopicRevisionInput, actor: ProjectActor): Promise<TopicWriteOutcome>
	/** 讀取的來源是變更集（ID），或 MCP 的 `at`（也可以是長期分支，要建立服務時給 `branches`；Issue #265）。 */
	list(idOrSlug: string, at: ContentAt, actor: ProjectActor, options?: TopicListOptions): Promise<Readonly<{ topics: readonly TopicView[]; diagnostics: readonly Diagnostic[] }>>
	get(idOrSlug: string, at: ContentAt, topicId: string, actor: ProjectActor): Promise<TopicRead>
}>

const CONTENT_FIELDS = ['title', 'summary', 'userStories', 'links', 'references', 'status'] as const
/** 修改時帶 `null` 就拿掉的選填欄位。 */
const CLEARABLE_FIELDS: readonly string[] = Object.freeze(['summary', 'userStories', 'links', 'references'])

function viewOf(stored: StoredResource): TopicView {
	const data = stored.data
	return Object.freeze({ id: stored.id, title: typeof data.title === 'string' ? data.title : '', status: typeof data.status === 'string' ? data.status : '', revision: stored.revision, deleted: stored.deleted })
}

/** 呼叫端寫了的欄位（`undefined` 當成沒寫，JSON 本來就沒有 `undefined`）。 */
function content(input: TopicContentInput): Record<string, unknown> {
	const result: Record<string, unknown> = {}
	for (const field of CONTENT_FIELDS) if (input[field] !== undefined) result[field] = input[field]
	return result
}

function inConflict(id: string, context: WriteContext): boolean {
	return context.conflicts.some(item => item.kind === TOPIC_RESOURCE_KIND && item.key === id)
}

function conflict(id: string, context: WriteContext): TopicError {
	if (inConflict(id, context))
		return new TopicError('topic.revision_conflict', `Topic ${id} conflicts with the target branch. Read the target version in the change set (get_topic) and pass its revision as expectedRevision; the change set's own version is in its conflicts (D230, 23 §4).`)
	return new TopicError('topic.revision_conflict', `Topic ${id} changed since it was read; read it again and pass its current revision as expectedRevision.`)
}

function requireRevision(raw: unknown, id: string, context: WriteContext): ResourceRevision {
	if ((raw === undefined || raw === '') && inConflict(id, context)) throw conflict(id, context)
	if (typeof raw !== 'string' || raw === '' || raw.length > 200) throw new TopicError('topic.invalid_input', 'expectedRevision is the revision of the topic read before the change.')
	return raw as ResourceRevision
}

function requireId(raw: string): string {
	if (!isUuidV7(raw)) throw new TopicError('topic.not_found', `No topic ${JSON.stringify(raw)} in this change set.`)
	return raw
}

/** 儲存引擎和內容檢查的錯誤轉成這個服務的錯誤；其他錯誤照原樣往外丟。 */
function translated(error: unknown, id: string): unknown {
	if (error instanceof TopicValidationError) return new TopicError('topic.invalid', `${error.message} Nothing was written.`, error.diagnostics)
	if (!(error instanceof PersistenceError)) return error
	switch (error.code) {
		case 'persistence.resource_not_found': return new TopicError('topic.not_found', `No topic ${id} in this change set.`)
		case 'persistence.resource_deleted': return new TopicError('topic.deleted', `Topic ${id} is deleted; restore it first.`)
		case 'persistence.resource_not_deleted': return new TopicError('topic.not_deleted', `Topic ${id} is not deleted.`)
		case 'persistence.invalid_resource':
		case 'persistence.identity_mismatch':
		case 'persistence.invalid_json': return new TopicError('topic.unreadable', `Topic ${id} cannot be read: ${error.message}`)
		// `topics/` 被繞過服務改成符號連結（或路徑上有符號連結）：儲存引擎不跟隨，讀寫都不行（21 §4 也把它報成不符合版面）。
		case 'persistence.path_rejected': return new TopicError('topic.unreadable', `The topic folder ${TOPIC_DIRECTORY}/ was changed outside specdesk (it is not a plain folder), so topics cannot be read or written in this change set; validate_change_set reports it. Fix the folder first.`)
		default: return error
	}
}

function unreadable(path: string, error: PersistenceError): Diagnostic {
	return { code: 'topic.unreadable_resource', path, message: `This file cannot be read (${error.code}), so it was left out; it was changed outside specdesk.` }
}

/** 讀一個集合裡所有讀得懂的資源；讀不懂的檔案記成診斷、略過。 */
async function readAll(collection: Readonly<{ ids(): Promise<readonly string[]>; read(id: string): Promise<StoredResource | undefined> }>, directory: string, diagnostics: Diagnostic[]): Promise<readonly StoredResource[]> {
	const found: StoredResource[] = []
	let ids: readonly string[]
	// 整個集合資料夾讀不到（例如被換成符號連結或一般檔案，21 §4 報成不符合版面）：記一筆指名那個資料夾的診斷，其他集合照常讀。
	try { ids = await collection.ids() }
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		diagnostics.push({ code: 'topic.unreadable_folder', path: directory, message: `The folder ${directory}/ was changed outside specdesk (${error.code}), so nothing in it was read; validate_change_set reports it.` })
		return found
	}
	for (const id of ids) {
		try {
			const stored = await collection.read(id)
			if (stored) found.push(stored)
		}
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			diagnostics.push(unreadable(`${directory}/${id}.json`, error))
		}
	}
	return found
}

export function createTopicService(options: Readonly<{ changeSets: () => ChangeSetService; branches?: () => BranchContentReader }>): TopicService {
	async function write(idOrSlug: string, changeSetId: string, actor: ProjectActor, id: string, run: (engine: FileNativePersistence, context: WriteContext) => Promise<StoredResource>): Promise<TopicWriteOutcome> {
		let stored: StoredResource | undefined
		try {
			const outcome = await options.changeSets().write(idOrSlug, changeSetId, actor, {
				categories: ['topic'],
				run: async (engine, context) => { stored = await run(engine, context) },
			})
			return { written: outcome.written, changeSet: outcome.changeSet, topic: viewOf(stored!) }
		}
		catch (error) {
			throw translated(error, id)
		}
	}

	async function readStored(engine: FileNativePersistence, id: string): Promise<StoredResource> {
		const stored = await engine.collection(TOPIC_RESOURCE_KIND).read(id)
		if (!stored) throw new TopicError('topic.not_found', `No topic ${id} in this change set.`)
		return stored
	}

	async function create(idOrSlug: string, changeSetId: string, input: TopicContentInput, actor: ProjectActor): Promise<TopicWriteOutcome> {
		return write(idOrSlug, changeSetId, actor, '(new)', async (engine) => {
			const data = { status: 'active', ...content(input) } as JsonObject
			const { id } = await engine.collection(TOPIC_RESOURCE_KIND).create(data)
			return readStored(engine, id)
		})
	}

	async function update(idOrSlug: string, changeSetId: string, topicId: string, input: TopicUpdateInput, actor: ProjectActor): Promise<TopicWriteOutcome> {
		return write(idOrSlug, changeSetId, actor, topicId, async (engine, context) => {
			const id = requireId(topicId)
			const expectedRevision = requireRevision(input.expectedRevision, id, context)
			const changes = content(input)
			if (Object.keys(changes).length === 0) throw new TopicError('topic.invalid_input', 'Pass at least one of title, summary, userStories, links, references and status; what is left out stays as it is.')
			const current = await readStored(engine, id)
			const data: Record<string, unknown> = { ...current.data, ...changes }
			for (const field of CLEARABLE_FIELDS) if (changes[field] === null) delete data[field]
			const result = await engine.collection(TOPIC_RESOURCE_KIND).update({ id, expectedRevision, data: data as JsonObject })
			if (!result.ok) throw conflict(id, context)
			return readStored(engine, id)
		})
	}

	function lifecycle(action: 'delete' | 'restore') {
		return (idOrSlug: string, changeSetId: string, topicId: string, input: TopicRevisionInput, actor: ProjectActor): Promise<TopicWriteOutcome> =>
			write(idOrSlug, changeSetId, actor, topicId, async (engine, context) => {
				const id = requireId(topicId)
				const expectedRevision = requireRevision(input.expectedRevision, id, context)
				const collection = engine.collection(TOPIC_RESOURCE_KIND)
				const result = action === 'delete' ? await collection.delete({ id, expectedRevision }) : await collection.restore({ id, expectedRevision })
				if (!result.ok) throw conflict(id, context)
				return readStored(engine, id)
			})
	}

	async function readIn<T>(idOrSlug: string, at: ContentAt, actor: ProjectActor, id: string, run: (reader: ContentReader) => Promise<T>): Promise<T> {
		try {
			return await readContentAt(options.changeSets(), options.branches, idOrSlug, at, actor, run)
		}
		catch (error) {
			throw translated(error, id)
		}
	}

	async function list(idOrSlug: string, at: ContentAt, actor: ProjectActor, listOptions: TopicListOptions = {}): Promise<Readonly<{ topics: readonly TopicView[]; diagnostics: readonly Diagnostic[] }>> {
		return readIn(idOrSlug, at, actor, '(list)', reader => reader.snapshot(async (source) => {
			const diagnostics: Diagnostic[] = []
			const topics = (await readAll(source.collection(TOPIC_RESOURCE_KIND), TOPIC_DIRECTORY, diagnostics))
				.filter(stored => (listOptions.includeDeleted === true || !stored.deleted) && (listOptions.status === undefined || stored.data.status === listOptions.status))
				.map(viewOf)
			return { topics, diagnostics }
		}))
	}

	async function get(idOrSlug: string, at: ContentAt, topicId: string, actor: ProjectActor): Promise<TopicRead> {
		return readIn(idOrSlug, at, actor, topicId, reader => reader.snapshot(async (source) => {
			const stored = isUuidV7(topicId) ? await source.collection(TOPIC_RESOURCE_KIND).read(topicId) : undefined
			if (!stored) throw new TopicError('topic.not_found', `No topic ${JSON.stringify(topicId)} in ${sourceLabel(at)}.`)
			const derivedBy: TopicRead['derivedBy'][number][] = []
			const diagnostics: Diagnostic[] = []
			// 每種語意資源（包括名詞）和 Lifecycle 都可以帶 derivedFrom（11 §7.3〔推得：D250〕）。這裡直接讀這幾個集合，不用衍生索引的 `referencesTo`：
			// 變更集的 worktree 快照沒有 tree OID，索引不能快取，每次建索引要讀整個 Workspace 加上算 Asset 內容的雜湊，比只讀語意集合更貴。
			const holders: readonly (readonly [SemanticStoredKind, string])[] = [...SEMANTIC_RESOURCE_KINDS.map(kind => [kind, SEMANTIC_DIRECTORIES[kind]] as const), [LIFECYCLE_RESOURCE_KIND, LIFECYCLE_DIRECTORY]]
			for (const [kind, directory] of holders) {
				for (const node of await readAll(source.collection(kind), directory, diagnostics)) {
					if (node.deleted) continue
					const list = node.data[DERIVED_FROM_FIELD]
					for (const [index, target] of (Array.isArray(list) ? list : []).entries()) {
						if (target === topicId) derivedBy.push({ kind, id: node.id, file: `${directory}/${node.id}.json`, path: `/${DERIVED_FROM_FIELD}/${index}` })
					}
				}
			}
			const data = stored.data
			const topic = {
				...viewOf(stored),
				...(typeof data.summary === 'string' ? { summary: data.summary } : {}),
				...(Array.isArray(data.userStories) ? { userStories: data.userStories.filter((item): item is string => typeof item === 'string') } : {}),
				...(Array.isArray(data.links) ? { links: data.links.filter((item): item is string => typeof item === 'string') } : {}),
				...(Array.isArray(data.references) ? { references: topicAssetRefs(data) } : {}),
			}
			return { topic, derivedBy, diagnostics }
		}))
	}

	return Object.freeze({ create, update, remove: lifecycle('delete'), restore: lifecycle('restore'), list, get })
}

/**
 * 主題的參考資料是 Asset 的引用來源（20 §8 第 2 點、D115）：「沒有引用的 Asset」不列出被主題引用的 Asset。已軟刪除的主題不算（D58：
 * 已刪除的資源預設不出現；它要復原時，引用已刪除的 Asset 照 D110 只警告）。讀不懂的主題檔案，或整個 `topics/` 資料夾讀不到（例如被換成
 * 符號連結）時，那些主題的引用無從得知：清單照樣列出，但這些 Asset 可能其實有人引用，validate 另外報那些檔案或資料夾（21 §4）。
 */
export const TOPIC_ASSET_REFERENCES: AssetReferenceSource = Object.freeze({
	name: 'topic.references',
	referencedAssetIds: (reader: ContentReader) => reader.snapshot(async (source) => {
		const ids = new Set<string>()
		for (const topic of await readAll(source.collection(TOPIC_RESOURCE_KIND), TOPIC_DIRECTORY, [])) {
			if (topic.deleted) continue
			for (const id of topicAssetRefs(topic.data)) ids.add(id)
		}
		return ids
	}),
})
