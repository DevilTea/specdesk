import type { ResourceRevision } from '../../application/dto/revisions'
import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic, JsonObject, JsonValue } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence, StoredResource } from '../../persistence/file-native'
import { FIXTURE_DIRECTORY, FIXTURE_NOUN_FIELD, FIXTURE_RESOURCE_KIND, FixtureValidationError } from '../../platform/fixtures/fixture'
import { nameTableOf, resolveIn, resolveName } from '../../platform/semantic/names'
import type { ProjectActor } from '../../platform/projects/service'
import { SEMANTIC_DIRECTORIES } from '../../platform/semantic/collections'
import { scenarioFixtureRefs } from '../../platform/semantic/schema'
import { readContentAt, sourceLabel, type BranchContentReader, type ContentAt, type ContentReader } from './branch-reader'
import type { ChangeSetService, ChangeSetView, WriteContext } from './change-sets'

/**
 * 範例資料的服務（P1-08；19 §4、24 §1「範例資料的寫入工具」；D91、D58、D130、D230）。
 *
 * - **寫入**（建立、修改、軟刪除、復原）都在變更集裡，透過變更集服務的 `write`，分類 `fixture`：權限照實際寫到的資源判斷
 *   （`fixture.write`）、作者記成 `fixture`、核准照 `fixture` 分類的規則（22 §1.1、§2.1）。D9：規格內容由 Agent 撰寫，寫入只有 MCP
 *   工具呼叫（`src/mcp/tools.ts`），沒有 HTTP 路由。24 §1 把範例資料的寫入列成自己的一組工具，和語意節點的批次寫入分開，所以
 *   只有 `fixture.write` 的 token 也列得出來。
 * - **內容檢查**在儲存引擎的集合裡（`src/platform/fixtures/fixture.ts`），不通過時整次寫入不算，回 `fixture.invalid` 和每一項診斷。
 * - **修改**：`name`、`value` 至少帶一個，沒帶的沿用目前的內容；修改、軟刪除、復原都要帶讀到的 `expectedRevision`。D230：衝突中的
 *   範例資料在 worktree 裡是目標分支的版本，沒帶或帶我方的舊 revision 都回衝突的說明。
 * - **以名詞當型別**（W-03d，19 §4〔推得：D324、D333〕）：`noun` 寫名詞的 `key`（不分大小寫，只看沒有刪除的名詞，D341）或內部 ID，存 ID；
 *   名稱找不到、同名的超過一個或不是名詞時拒絕（`fixture.invalid_input`）。修改時 `noun: null` 拿掉型別。值符不符合名詞是 validate 的 error，
 *   不在寫入時檢查（D333）。
 * - **讀取**：所有成員都能讀（D122）。列表不含 `value`（可能很大），已軟刪除的預設不列出（D58）；讀一份時附上 `value` 和引用它的
 *   Scenario（D142：範例資料顯示 JSON 和被誰引用；已軟刪除的 Scenario 不列）。
 */

export type FixtureErrorCode =
	| 'fixture.invalid_input'
	| 'fixture.invalid'
	| 'fixture.not_found'
	| 'fixture.deleted'
	| 'fixture.not_deleted'
	| 'fixture.revision_conflict'
	| 'fixture.unreadable'

export const FIXTURE_ERROR_HTTP_STATUS: Readonly<Record<FixtureErrorCode, number>> = Object.freeze({
	'fixture.invalid_input': 400,
	'fixture.invalid': 400,
	'fixture.not_found': 404,
	'fixture.deleted': 409,
	'fixture.not_deleted': 409,
	'fixture.revision_conflict': 409,
	'fixture.unreadable': 422,
})

export class FixtureError extends Error {
	readonly code: FixtureErrorCode
	readonly diagnostics: readonly Diagnostic[]

	constructor(code: FixtureErrorCode, message: string, diagnostics: readonly Diagnostic[] = []) {
		super(message)
		this.name = 'FixtureError'
		this.code = code
		this.diagnostics = diagnostics.length > 0 ? diagnostics : [{ code, path: '/', message }]
	}
}

/** 列表裡的一份範例資料（不含 `value`）。 */
export type FixtureView = Readonly<{ id: string; name: string; revision: string; deleted: boolean }>

/** 讀一份範例資料：內容和引用它的 Scenario。 */
export type FixtureRead = Readonly<{
	/** `noun` 是它當型別的名詞（W-03d）：ID，和名稱寫回會解析回同一個名詞時的 `key`（不存在、已刪除、同名的有好幾個時沒有 `key`）。 */
	fixture: FixtureView & Readonly<{ value: JsonValue; noun?: Readonly<{ id: string; key?: string }> }>
	/** 引用它的 Scenario（沒有軟刪除的），`path` 是 Scenario 檔案裡的 JSON pointer。 */
	referencedBy: readonly Readonly<{ kind: 'scenario'; id: string; file: string; path: string }>[]
	/** 找引用時略過的、讀不懂的 Scenario 檔案（`path` 是 Workspace 裡的路徑）。 */
	diagnostics: readonly Diagnostic[]
}>

export type FixtureWriteOutcome = Readonly<{ written: boolean; changeSet: ChangeSetView; fixture: FixtureView }>

export type FixtureCreateInput = Readonly<{ name?: unknown; value?: unknown; noun?: unknown }>
export type FixtureUpdateInput = FixtureCreateInput & Readonly<{ expectedRevision?: unknown }>
export type FixtureRevisionInput = Readonly<{ expectedRevision?: unknown }>

export type FixtureService = Readonly<{
	create(idOrSlug: string, changeSetId: string, input: FixtureCreateInput, actor: ProjectActor): Promise<FixtureWriteOutcome>
	update(idOrSlug: string, changeSetId: string, fixtureId: string, input: FixtureUpdateInput, actor: ProjectActor): Promise<FixtureWriteOutcome>
	remove(idOrSlug: string, changeSetId: string, fixtureId: string, input: FixtureRevisionInput, actor: ProjectActor): Promise<FixtureWriteOutcome>
	restore(idOrSlug: string, changeSetId: string, fixtureId: string, input: FixtureRevisionInput, actor: ProjectActor): Promise<FixtureWriteOutcome>
	/** 讀取的來源是變更集（ID），或 MCP 的 `at`（也可以是長期分支，要建立服務時給 `branches`；Issue #265）。 */
	list(idOrSlug: string, at: ContentAt, actor: ProjectActor, options?: Readonly<{ includeDeleted?: boolean }>): Promise<Readonly<{ fixtures: readonly FixtureView[]; diagnostics: readonly Diagnostic[] }>>
	get(idOrSlug: string, at: ContentAt, fixtureId: string, actor: ProjectActor): Promise<FixtureRead>
}>

function viewOf(stored: StoredResource): FixtureView {
	return Object.freeze({ id: stored.id, name: typeof stored.data.name === 'string' ? stored.data.name : '', revision: stored.revision, deleted: stored.deleted })
}

/** 呼叫端寫了的欄位（`undefined` 當成沒寫，JSON 本來就沒有 `undefined`）；`noun` 另外解析（{@link nounId}）。 */
function content(input: FixtureCreateInput): JsonObject {
	return {
		...(input.name !== undefined ? { name: input.name as JsonValue } : {}),
		...(input.value !== undefined ? { value: input.value as JsonValue } : {}),
	}
}

/** `noun` 的寫法（名詞的 `key` 或內部 ID）換成名詞 ID；名稱解析只看沒有刪除的名詞（D341），找不到、有歧義或不是名詞時拒絕。 */
async function nounId(engine: FileNativePersistence, raw: unknown): Promise<string> {
	if (typeof raw !== 'string' || raw === '') throw new FixtureError('fixture.invalid_input', 'noun is the key or the internal ID of the noun this example data is typed by (19 §4).')
	if (isUuidV7(raw)) return raw
	const table = await engine.withReadLock(() => nameTableOf(engine.lookupUnlocked()))
	const found = resolveIn(table, raw)
	if (found.status === 'found' && found.kind === 'noun') return found.id
	if (found.status === 'ambiguous') throw new FixtureError('fixture.invalid_input', `${raw} names more than one live definition (${found.matches.map(item => `${item.kind} ${item.id}`).join(', ')}); write the noun's ID (D324, D341).`)
	if (found.status === 'found') throw new FixtureError('fixture.invalid_input', `${raw} names the ${found.kind} ${found.id}; example data is typed by a noun (19 §4).`)
	throw new FixtureError('fixture.invalid_input', `${raw} is not the key of a live noun in this change set${found.deleted.length > 0 ? ` (deleted: ${found.deleted.map(item => item.id).join(', ')}; a deleted noun holds no name, D341)` : ''}.`)
}

function inConflict(id: string, context: WriteContext): boolean {
	return context.conflicts.some(item => item.kind === FIXTURE_RESOURCE_KIND && item.key === id)
}

function conflict(id: string, context: WriteContext): FixtureError {
	if (inConflict(id, context))
		return new FixtureError('fixture.revision_conflict', `Example dataset ${id} conflicts with the target branch. Read the target version in the change set (get_fixture) and pass its revision as expectedRevision; the change set's own version is in its conflicts (D230, 23 §4).`)
	return new FixtureError('fixture.revision_conflict', `Example dataset ${id} changed since it was read; read it again and pass its current revision as expectedRevision.`)
}

function requireRevision(raw: unknown, id: string, context: WriteContext): ResourceRevision {
	if ((raw === undefined || raw === '') && inConflict(id, context)) throw conflict(id, context)
	if (typeof raw !== 'string' || raw === '' || raw.length > 200) throw new FixtureError('fixture.invalid_input', 'expectedRevision is the revision of the example dataset read before the change.')
	return raw as ResourceRevision
}

function requireId(raw: string): string {
	if (!isUuidV7(raw)) throw new FixtureError('fixture.not_found', `No example dataset ${JSON.stringify(raw)} in this change set.`)
	return raw
}

/** 儲存引擎和內容檢查的錯誤轉成這個服務的錯誤；其他錯誤照原樣往外丟。 */
function translated(error: unknown, id: string): unknown {
	if (error instanceof FixtureValidationError) return new FixtureError('fixture.invalid', `${error.message} Nothing was written.`, error.diagnostics)
	if (!(error instanceof PersistenceError)) return error
	switch (error.code) {
		case 'persistence.resource_not_found': return new FixtureError('fixture.not_found', `No example dataset ${id} in this change set.`)
		case 'persistence.resource_deleted': return new FixtureError('fixture.deleted', `Example dataset ${id} is deleted; restore it first.`)
		case 'persistence.resource_not_deleted': return new FixtureError('fixture.not_deleted', `Example dataset ${id} is not deleted.`)
		case 'persistence.invalid_resource':
		case 'persistence.identity_mismatch':
		case 'persistence.invalid_json': return new FixtureError('fixture.unreadable', `Example dataset ${id} cannot be read: ${error.message}`)
		// `fixtures/` 被繞過服務改成符號連結（或路徑上有符號連結）：儲存引擎不跟隨，讀寫都不行（21 §4 也把它報成不符合版面）。
		case 'persistence.path_rejected': return new FixtureError('fixture.unreadable', `The example data folder ${FIXTURE_DIRECTORY}/ was changed outside specdesk (it is not a plain folder), so example data cannot be read or written in this change set; validate_change_set reports it. Fix the folder first.`)
		default: return error
	}
}

export function createFixtureService(options: Readonly<{ changeSets: () => ChangeSetService; branches?: () => BranchContentReader }>): FixtureService {
	async function write(idOrSlug: string, changeSetId: string, actor: ProjectActor, id: string, run: (engine: FileNativePersistence, context: WriteContext) => Promise<StoredResource>): Promise<FixtureWriteOutcome> {
		let stored: StoredResource | undefined
		try {
			const outcome = await options.changeSets().write(idOrSlug, changeSetId, actor, {
				categories: ['fixture'],
				run: async (engine, context) => { stored = await run(engine, context) },
			})
			return { written: outcome.written, changeSet: outcome.changeSet, fixture: viewOf(stored!) }
		}
		catch (error) {
			throw translated(error, id)
		}
	}

	async function readStored(engine: FileNativePersistence, id: string): Promise<StoredResource> {
		const stored = await engine.collection(FIXTURE_RESOURCE_KIND).read(id)
		if (!stored) throw new FixtureError('fixture.not_found', `No example dataset ${id} in this change set.`)
		return stored
	}

	async function create(idOrSlug: string, changeSetId: string, input: FixtureCreateInput, actor: ProjectActor): Promise<FixtureWriteOutcome> {
		return write(idOrSlug, changeSetId, actor, '(new)', async (engine) => {
			const data = { ...content(input), ...(input.noun !== undefined && input.noun !== null ? { [FIXTURE_NOUN_FIELD]: await nounId(engine, input.noun) } : {}) }
			const { id } = await engine.collection(FIXTURE_RESOURCE_KIND).create(data)
			return readStored(engine, id)
		})
	}

	async function update(idOrSlug: string, changeSetId: string, fixtureId: string, input: FixtureUpdateInput, actor: ProjectActor): Promise<FixtureWriteOutcome> {
		return write(idOrSlug, changeSetId, actor, fixtureId, async (engine, context) => {
			const id = requireId(fixtureId)
			const expectedRevision = requireRevision(input.expectedRevision, id, context)
			const changes = content(input)
			if (Object.keys(changes).length === 0 && input.noun === undefined) throw new FixtureError('fixture.invalid_input', 'Pass name, value, noun or several of them; what is left out stays as it is.')
			const current = await readStored(engine, id)
			const data: JsonObject = { ...current.data, ...changes }
			if (input.noun === null) delete data[FIXTURE_NOUN_FIELD]
			else if (input.noun !== undefined) data[FIXTURE_NOUN_FIELD] = await nounId(engine, input.noun)
			const result = await engine.collection(FIXTURE_RESOURCE_KIND).update({ id, expectedRevision, data })
			if (!result.ok) throw conflict(id, context)
			return readStored(engine, id)
		})
	}

	function lifecycle(action: 'delete' | 'restore') {
		return (idOrSlug: string, changeSetId: string, fixtureId: string, input: FixtureRevisionInput, actor: ProjectActor): Promise<FixtureWriteOutcome> =>
			write(idOrSlug, changeSetId, actor, fixtureId, async (engine, context) => {
				const id = requireId(fixtureId)
				const expectedRevision = requireRevision(input.expectedRevision, id, context)
				const collection = engine.collection(FIXTURE_RESOURCE_KIND)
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

	async function list(idOrSlug: string, at: ContentAt, actor: ProjectActor, listOptions: Readonly<{ includeDeleted?: boolean }> = {}): Promise<Readonly<{ fixtures: readonly FixtureView[]; diagnostics: readonly Diagnostic[] }>> {
		return readIn(idOrSlug, at, actor, '(list)', reader => reader.snapshot(async (source) => {
			const collection = source.collection(FIXTURE_RESOURCE_KIND)
			const fixtures: FixtureView[] = []
			const diagnostics: Diagnostic[] = []
			for (const id of await collection.ids()) {
				let stored: StoredResource | undefined
				try { stored = await collection.read(id) }
				catch (error) {
					if (!(error instanceof PersistenceError)) throw error
					diagnostics.push(unreadable(`${FIXTURE_DIRECTORY}/${id}.json`, error))
					continue
				}
				if (stored && (listOptions.includeDeleted === true || !stored.deleted)) fixtures.push(viewOf(stored))
			}
			return { fixtures, diagnostics }
		}))
	}

	async function get(idOrSlug: string, at: ContentAt, fixtureId: string, actor: ProjectActor): Promise<FixtureRead> {
		return readIn(idOrSlug, at, actor, fixtureId, reader => reader.snapshot(async (source) => {
			const stored = isUuidV7(fixtureId) ? await source.collection(FIXTURE_RESOURCE_KIND).read(fixtureId) : undefined
			if (!stored) throw new FixtureError('fixture.not_found', `No example dataset ${JSON.stringify(fixtureId)} in ${sourceLabel(at)}.`)
			const referencedBy: FixtureRead['referencedBy'][number][] = []
			const diagnostics: Diagnostic[] = []
			const scenarios = source.collection('scenario')
			for (const id of await scenarios.ids()) {
				const file = `${SEMANTIC_DIRECTORIES.scenario}/${id}.json`
				let scenario: StoredResource | undefined
				try { scenario = await scenarios.read(id) }
				catch (error) {
					if (!(error instanceof PersistenceError)) throw error
					diagnostics.push(unreadable(file, error))
					continue
				}
				if (!scenario || scenario.deleted) continue
				for (const [index, target] of scenarioFixtureRefs(scenario.data).entries()) {
					if (target === fixtureId) referencedBy.push({ kind: 'scenario', id, file, path: `/fixtures/${index}` })
				}
			}
			const typedBy = typeof stored.data[FIXTURE_NOUN_FIELD] === 'string' ? stored.data[FIXTURE_NOUN_FIELD] : undefined
			let nounKey: string | undefined
			if (typedBy !== undefined) {
				try {
					const noun = await source.collection('noun').read(typedBy)
					// 名稱寫回時會解析回同一個名詞才給 `key`（已刪除、同名的有好幾個時不給，11 §2〔推得：D324、D341〕）。
					if (noun && typeof noun.data.key === 'string') {
						const resolved = await resolveName(source, noun.data.key)
						if (resolved.status === 'found' && resolved.id === typedBy) nounKey = noun.data.key
					}
				}
				catch (error) {
					if (!(error instanceof PersistenceError)) throw error
				}
			}
			return { fixture: { ...viewOf(stored), value: stored.data.value ?? null, ...(typedBy !== undefined ? { noun: { id: typedBy, ...(nounKey ? { key: nounKey } : {}) } } : {}) }, referencedBy, diagnostics }
		}))
	}

	return Object.freeze({ create, update, remove: lifecycle('delete'), restore: lifecycle('restore'), list, get })
}

function unreadable(path: string, error: PersistenceError): Diagnostic {
	return { code: 'fixture.unreadable_resource', path, message: `This file cannot be read (${error.code}), so it was left out; it was changed outside specdesk.` }
}
