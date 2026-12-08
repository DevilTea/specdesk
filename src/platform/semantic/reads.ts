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
import { resolveName } from './names'
import { compareRules } from './rule-rank'
import {
	fragmentsText,
	LIFECYCLE_RESOURCE_KIND,
	RULE_PARENT_FIELD,
	SEMANTIC_RESOURCE_KINDS,
	type SemanticResourceKind,
	type SemanticStoredKind,
} from './schema'
import { hasTextRefSyntax, renderTextRefs, statementLabel, textRefIds, type TextRefRendering, type TextRefTarget } from './text-refs'

/**
 * 語意節點的聚焦讀取（P1-03、F-01；24 §1「另外提供幾個聚焦的讀取工具」，D67）：讀單一節點、大綱、搜尋。MCP 的讀取工具和 Workbench
 * 用的 HTTP 讀取（`src/server/semantic-http.ts`）共用這裡，都在變更集的唯讀檢視上讀（`ChangeSetReader`）。24 §1 的設計原則：
 * 從 Agent 的工作流程出發、考慮上下文大小和分頁，所以大綱只列出結構（ID、標題、關係、Rule 的 statement），完整內容用單一節點讀。
 *
 * - D321 之後 Rule 是自己的資源：用 ID 讀 Rule 時 `resource` 就是 Rule 本身（寫入時 `expectedRevisions` 用它的 revision）。Feature 的
 *   資料不帶 Rule；讀 Feature 時另外附上它的 Rule（`rules`，依 `rank` 再依 ID，11 §2），大綱的 Feature 也列出它的 Rule。
 * - **實際上已刪除**（11 §2〔推得：D58、D321〕）：所屬的 Feature 軟刪除時，它的 Rule 也算已刪除。讀取預設不列出已軟刪除的資源和
 *   這種 Rule（D58）；`includeDeleted` 時一起列出，帶 `deleted: true`。用 ID 讀單一節點時一律讀得到，帶 `deleted`，Rule 因為 Feature 而算
 *   已刪除時另外帶 `parentDeleted: true`（要復原的是 Feature）。
 * - 每個節點都附上它的資源和 revision。
 * - 讀不懂的檔案（繞過服務的修改）只略過那一個，列在回應的 `diagnostics`（`semantic.unreadable_resource`，`path` 是 Workspace
 *   裡的路徑），不讓一個壞掉的檔案擋住整個讀取（D110）。
 * - **Lifecycle**（P1-17；24 §1 第 1 階段補充的讀取工具）：用 ID 讀到的 Lifecycle 附上 `lifecycle`（digest 和 `lifecycle-check.ts`
 *   的檢查結果：`define()` 的 warning、assertion 的結果、「檢查沒有完成」）；大綱在三種節點之後列出 Lifecycle（`kind: 'lifecycle'`，
 *   title 是主體的 title）；搜尋也找主體的 title、summary、事件的 title、狀態的敘述和 notes。
 * - **Scenario 的 `eventPath`**（P1-21）：用 ID 讀到帶 `eventPath` 的 Scenario 時附上 `replay`（`event-path.ts` 的重放結果）。
 * - **`{{ref}}` 的顯示**（P1-05，21 §2〔共識：D250、D258、D259〕）：用 ID 讀到的 Rule statement 有 `{{ref:` 時附上 `statements`（顯示
 *   文字和引用清單），`data.statement` 保留原文供寫回。大綱和搜尋只回原文：它們是找節點用的，要看換好的文字時用 ID 讀。
 * - **名詞**（F-02；24 §1「基礎重構之後的批次寫入」〔推得：D321〕的資源種類）：用 ID 讀得到；也可以用 `key` 讀（{@link readSemanticNodeByKey}，
 *   24 §1「讀寫工具接受和回傳名稱」，只看沒有刪除的名詞，D341）。大綱在 Scenario 之後列出名詞（`key`、`title`）；搜尋也找 `key`、
 *   `title` 和 `definition` 的文字（不分大小寫）。
 */

/** 用 ID 讀得到的節點種類：五種語意節點和 Lifecycle。 */
export type SemanticReadKind = SemanticStoredKind

/** 大綱依這個順序列出種類（Story、Feature、Scenario、名詞，再來是 Lifecycle）；Rule 列在所屬的 Feature 底下。 */
export const OUTLINE_KINDS = Object.freeze(['story', 'feature', 'scenario', 'noun', LIFECYCLE_RESOURCE_KIND] as const)
export type OutlineKind = typeof OUTLINE_KINDS[number]

type StoredRead = Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>

/** 所有 Lifecycle，逐一讀（不做 merifold 的檢查，大綱和搜尋用不到）；讀不懂的檔案略過，記進 `skipped`。 */
async function readLifecycles(source: SemanticSource, options: Readonly<{ includeDeleted?: boolean }>, skipped: Diagnostic[]): Promise<readonly StoredRead[]> {
	const result: StoredRead[] = []
	for (const id of await source.collection(LIFECYCLE_RESOURCE_KIND).ids()) {
		let read: StoredRead | undefined
		try { read = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			skipped.push(unreadableFile(`${LIFECYCLE_DIRECTORY}/${id}.json`, error))
			continue
		}
		if (read && (options.includeDeleted === true || !read.deleted)) result.push(read)
	}
	return result
}

function unreadableFile(path: string, error: PersistenceError): Diagnostic {
	return { code: 'semantic.unreadable_resource', path, message: `This file cannot be read (${error.code}), so it was left out; it was changed outside specdesk.` }
}

/** 一種集合裡的語意節點（包括已軟刪除的），逐一讀；讀不懂的檔案略過，記進 `skipped`。 */
async function readEach<Kind extends SemanticResourceKind>(source: SemanticSource, kind: Kind, skipped: Diagnostic[]): Promise<readonly SemanticNodeRead<Kind>[]> {
	const result: SemanticNodeRead<Kind>[] = []
	for (const id of await source.collection(kind).ids()) {
		let read: SemanticNodeRead<Kind> | undefined
		try { read = await readSemanticNode(source, kind, id) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			skipped.push(unreadableFile(`${SEMANTIC_DIRECTORIES[kind]}/${id}.json`, error))
			continue
		}
		if (read) result.push(read)
	}
	return result
}

export const DEFAULT_OUTLINE_LIMIT = 100
export const MAX_OUTLINE_LIMIT = 500
export const DEFAULT_SEARCH_LIMIT = 50
export const MAX_SEARCH_LIMIT = 200

/** 節點的資源：寫入時 `expectedRevisions` 用它的 ID 和 revision。 */
export type SemanticResourceRef = Readonly<{ kind: SemanticStoredKind; id: string; revision: ResourceRevision; deleted: boolean; title: string }>

/** Feature 底下的一條 Rule（讀 Feature 和大綱用）。`deleted` 是 Rule 自己的刪除標記。 */
export type RuleSummary = Readonly<{ id: string; revision: ResourceRevision; rank: string; statement: string; deleted?: true; constrains?: readonly string[]; uiNotNeeded?: true }>

export type SemanticNodeView = Readonly<{
	/** `deleted` 是實際上已刪除；Rule 因為所屬的 Feature 已軟刪除而算已刪除時另外帶 `parentDeleted`。 */
	node: Readonly<{ kind: SemanticReadKind; id: string; deleted: boolean; parentDeleted?: true; data: JsonObject }>
	resource: SemanticResourceRef
	/** 內容本身的檢查結果（只有繞過服務修改過的檔案才會有）；透過服務讀時也附上找的時候略過的、讀不懂的檔案（`semantic.unreadable_resource`）。 */
	diagnostics: readonly Diagnostic[]
	/** Feature 才有：它的 Rule，依 `rank` 再依 ID（11 §2）。預設不列出帶刪除標記的 Rule（`includeDeletedRules` 時一起列出）。 */
	rules?: readonly RuleSummary[]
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
	 * Rule 的 statement 裡有 `{{ref:` 時才有（P1-05，21 §2〔共識：D250、D258、D259〕，`text-refs.ts`）：statement 的顯示文字（標記換成
	 * 目標 statement 的第一行，已刪除、不存在的加上標示，跳脫的 `\{{ref:` 換成字面文字）和它的引用（id、kind、label、deleted、missing）。
	 * `path` 相對於 `node.data`。`node.data.statement` 保留原文，寫回時用它。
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
 * Rule 所屬的 Feature 已軟刪除（Rule 實際上算已刪除，11 §2〔推得：D58、D321〕）。Feature 不存在、讀不懂或不是 Feature 時不算（那是
 * validate 的 error，D110）。
 */
async function parentDeleted(source: SemanticSource, data: JsonObject, skipped?: Diagnostic[]): Promise<boolean> {
	const parent = data[RULE_PARENT_FIELD]
	if (!isUuidV7(parent)) return false
	try { return (await source.collection('feature').read(parent))?.deleted === true }
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		const path = `${SEMANTIC_DIRECTORIES.feature}/${parent}.json`
		if (skipped && !skipped.some(item => item.path === path)) skipped.push(unreadableFile(path, error))
		return false
	}
}

/** 讀一個節點的選項：`includeDeletedRules` 讀 Feature 時也列出帶刪除標記的 Rule；`lifecycleViews` 是 Lifecycle 要算的檢視。 */
export type SemanticNodeReadOptions = Readonly<{ includeDeletedRules?: boolean; lifecycleViews?: readonly LifecycleViewName[] }>

/**
 * 用 ID 讀一個節點；找不到時 `view` 是 undefined。`diagnostics` 是找的時候略過的、讀不懂的檔案。這個 ID 的資源檔案本身讀不懂時丟出
 * {@link SemanticReadError}（`semantic.unreadable_resource`）。
 */
export async function readSemanticNodeById(source: SemanticSource, id: string, options: SemanticNodeReadOptions = {}): Promise<Readonly<{ view?: SemanticNodeView; diagnostics: readonly Diagnostic[] }>> {
	const found = await findNodeById(source, id, options)
	if (!found.view || found.view.node.kind !== 'rule') return found
	const raw = found.view.node.data.statement
	if (typeof raw !== 'string' || !hasTextRefSyntax(raw)) return found
	const skipped = [...found.diagnostics]
	const resolve = await textRefTargets(source, textRefIds(raw), skipped)
	return { view: { ...found.view, statements: [{ node: id, path: '/statement', ...renderTextRefs(raw, resolve) }] }, diagnostics: skipped }
}

/**
 * 用名稱讀一個定義（F-02 是名詞的 `key`；24 §1「讀寫工具接受和回傳名稱」〔共識：D323、D324〕）：只看沒有刪除的定義（D341），比對
 * 不分大小寫（`names.ts`）。找不到時丟出 {@link SemanticReadError}（`semantic.node_not_found`；有已軟刪除的定義用這個名稱時，訊息
 * 寫出它的 ID，要用 ID 讀或復原）；同名的沒有刪除的定義超過一個（同步帶進來的重複）時丟出 `semantic.name_ambiguous`，列出它們的 ID，
 * 不替呼叫端挑一個。
 */
export async function readSemanticNodeByKey(source: SemanticSource, key: string, options: SemanticNodeReadOptions = {}): Promise<Readonly<{ view: SemanticNodeView; diagnostics: readonly Diagnostic[] }>> {
	const unreadable: string[] = []
	const resolved = await resolveName(source, key, unreadable)
	const skipped = unreadable.map(id => ({ code: 'semantic.unreadable_resource', path: `${SEMANTIC_DIRECTORIES.noun}/${id}.json`, message: 'This file cannot be read, so it was left out when looking up the name; it was changed outside specdesk.' }))
	if (resolved.status === 'ambiguous')
		throw new SemanticReadError('semantic.name_ambiguous', `${key} is the name of more than one definition in this change set (${resolved.matches.map(item => `${item.kind} ${item.id} (${item.key})`).join(', ')}); names are unique ignoring case, and validate reports this as an error (D324, D341). Read them by ID, and rename all but one.`)
	if (resolved.status === 'missing') {
		const deleted = resolved.deleted.length > 0 ? ` Deleted definitions do not hold a name (D341); ${resolved.deleted.map(item => `the ${item.kind} ${item.id} (${item.key})`).join(', ')} ${resolved.deleted.length === 1 ? 'is' : 'are'} deleted: read by ID, or restore it.` : ''
		const files = skipped.length > 0 ? ` ${skipped.length} file(s) could not be read and were skipped: ${skipped.map(item => item.path).join(', ')}.` : ''
		throw new SemanticReadError('semantic.node_not_found', `${key} is not the name of a definition in this change set.${deleted}${files}`)
	}
	const found = await readSemanticNodeById(source, resolved.id, options)
	if (!found.view) throw new SemanticReadError('semantic.node_not_found', `${key} is not the name of a definition in this change set.`)
	return { view: found.view, diagnostics: [...skipped, ...found.diagnostics] }
}

/** 種類不對的目標最多讀幾個檔案來取 label（超過的用 ID）；只有繞過服務的檔案才可能超過（寫入時一段 statement 最多 100 個引用）。 */
export const MAX_TEXT_REF_LABEL_READS = 200

/**
 * 引用目標的顯示內容（D258）：
 * - Rule 用 statement 的第一行，`deleted` 包括所屬的 Feature 已軟刪除。檔案在、但讀不懂時 label 用 ID（不是「不存在」），檔案記進
 *   `skipped`（`semantic.unreadable_resource`），每個檔案只記一次；Rule 讀得懂、但它的 Feature 讀不懂時，Feature 的檔案也記進去。
 * - 種類不對的目標（validate 會報 error）：每個集合（語意節點、Lifecycle、範例資料）和 Asset 各列一次 ID，認出種類，label 是資源的
 *   title（Lifecycle 是主體的 title，範例資料、Asset 是名稱），沒有或讀不懂時用 ID。這樣解析不到的 ID 不必逐一讀檔。
 */
async function textRefTargets(source: SemanticSource, ids: readonly string[], skipped: Diagnostic[]): Promise<(id: string) => TextRefTarget | undefined> {
	const targets = new Map<string, TextRefTarget>()
	const remaining = new Set(ids)
	if (remaining.size === 0) return () => undefined
	const rules = new Set(await source.collection('rule').ids())
	for (const id of [...remaining]) {
		if (!rules.has(id)) continue
		remaining.delete(id)
		let read: StoredRead | undefined
		try { read = await source.collection('rule').read(id) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			const path = `${SEMANTIC_DIRECTORIES.rule}/${id}.json`
			if (!skipped.some(item => item.path === path)) skipped.push(unreadableFile(path, error))
			targets.set(id, { kind: 'rule', label: id, deleted: false })
			continue
		}
		if (read) targets.set(id, { kind: 'rule', label: statementLabel(typeof read.data.statement === 'string' ? read.data.statement : ''), deleted: read.deleted || await parentDeleted(source, read.data, skipped) })
	}
	if (remaining.size === 0) return id => targets.get(id)
	const hits: { id: string; kind: string }[] = []
	for (const kind of [...SEMANTIC_RESOURCE_KINDS.filter(kind => kind !== 'rule'), LIFECYCLE_RESOURCE_KIND, FIXTURE_RESOURCE_KIND]) {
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

function ruleSummary(read: SemanticNodeRead<'rule'>): RuleSummary {
	const data = read.data as Record<string, unknown>
	const ids = (value: unknown): readonly string[] | undefined => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
	return {
		id: read.id,
		revision: read.revision,
		rank: typeof data.rank === 'string' ? data.rank : '',
		statement: typeof data.statement === 'string' ? data.statement : '',
		...(read.deleted ? { deleted: true as const } : {}),
		...(ids(data.constrains) ? { constrains: ids(data.constrains)! } : {}),
		...(data.uiNotNeeded === true ? { uiNotNeeded: true as const } : {}),
	}
}

async function findNodeById(source: SemanticSource, id: string, options: SemanticNodeReadOptions): Promise<Readonly<{ view?: SemanticNodeView; diagnostics: readonly Diagnostic[] }>> {
	const skipped: Diagnostic[] = []
	if (!isUuidV7(id)) return { diagnostics: skipped }
	for (const kind of SEMANTIC_RESOURCE_KINDS) {
		let read: SemanticNodeRead<typeof kind> | undefined
		try { read = await readSemanticNode(source, kind, id) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			throw new SemanticReadError('semantic.unreadable_resource', `The ${kind} ${id} cannot be read (${error.code}); it was changed outside specdesk.`)
		}
		if (!read) continue
		const replay = kind === 'scenario' ? await scenarioReplay(source, read.data, read.deleted) : undefined
		// 讀 Rule 時讀不懂的 Feature 檔案、讀 Feature 時讀不懂的 Rule 檔案（可能屬於它）記進 `skipped`。
		const viaParent = kind === 'rule' && !read.deleted && await parentDeleted(source, read.data, skipped)
		const rules = kind === 'feature' ? groupRules(await readEach(source, 'rule', skipped), options.includeDeletedRules === true).get(id) ?? [] : undefined
		return {
			view: {
				node: { kind, id, deleted: read.deleted || viaParent, ...(viaParent ? { parentDeleted: true as const } : {}), data: read.data },
				resource: refOf(kind, read),
				diagnostics: read.diagnostics,
				...(rules ? { rules } : {}),
				...(replay ? { replay } : {}),
			},
			diagnostics: skipped,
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
	return { diagnostics: skipped }
}

export type OutlineEntry = Readonly<{
	kind: OutlineKind
	id: string
	revision: ResourceRevision
	deleted?: true
	title: string
	/** 名詞才有：它的 `key`（名稱空間裡的名稱，D340）。 */
	key?: string
	motivates?: readonly string[]
	demonstrates?: readonly string[]
	/** Feature 才有：它的 Rule，依 `rank` 再依 ID。 */
	rules?: readonly RuleSummary[]
}>

/** `diagnostics`：讀不懂、所以略過的檔案。 */
export type SemanticOutline = Readonly<{ entries: readonly OutlineEntry[]; nextCursor?: string; diagnostics: readonly Diagnostic[] }>

export type OutlineOptions = Readonly<{ kinds?: readonly OutlineKind[]; includeDeleted?: boolean; cursor?: string; limit?: number }>

/**
 * 大綱：依種類（Story、Feature、Scenario、名詞、Lifecycle）再依 ID 排列，Rule 列在所屬的 Feature 底下（`rules`，依 `rank` 再依 ID）。`parent`
 * 不存在或不是 Feature 的 Rule 不在大綱裡（validate 會報 error，D110），用搜尋或 ID 讀得到。`cursor` 是上一頁的 `nextCursor`
 * （`<種類>:<ID>`），從它之後接著列；頁和頁之間不保證是同一個版本（每一筆都帶 revision，寫入時照樣比對）。
 */
export async function semanticOutline(source: SemanticSource, options: OutlineOptions = {}): Promise<SemanticOutline> {
	const kinds = OUTLINE_KINDS.filter(kind => !options.kinds || options.kinds.includes(kind))
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_OUTLINE_LIMIT, 1), MAX_OUTLINE_LIMIT)
	const after = parseCursor(options.cursor)
	const includeDeleted = options.includeDeleted === true
	const entries: OutlineEntry[] = []
	const skipped: Diagnostic[] = []
	let rulesByParent: ReadonlyMap<string, readonly RuleSummary[]> | undefined
	for (const kind of kinds) {
		if (after && OUTLINE_KINDS.indexOf(kind) < OUTLINE_KINDS.indexOf(after.kind)) continue
		const reads = kind === LIFECYCLE_RESOURCE_KIND ? await readLifecycles(source, { includeDeleted }, skipped) : (await readEach(source, kind, skipped)).filter(read => includeDeleted || !read.deleted)
		if (kind === 'feature') rulesByParent ??= groupRules(await readEach(source, 'rule', skipped), includeDeleted)
		for (const read of reads) {
			if (after && kind === after.kind && read.id <= after.id) continue
			if (entries.length === limit) return { entries, nextCursor: `${entries.at(-1)!.kind}:${entries.at(-1)!.id}`, diagnostics: skipped }
			entries.push(outlineEntry(kind, read, rulesByParent))
		}
	}
	return { entries, diagnostics: skipped }
}

/** Rule 依 `parent` 分組，每組依 `rank` 再依 ID 排序；`includeDeleted` 時包括帶刪除標記的 Rule。 */
function groupRules(rules: readonly SemanticNodeRead<'rule'>[], includeDeleted: boolean): ReadonlyMap<string, readonly RuleSummary[]> {
	const groups = new Map<string, SemanticNodeRead<'rule'>[]>()
	for (const rule of rules) {
		const parent = rule.data[RULE_PARENT_FIELD]
		if ((!includeDeleted && rule.deleted) || typeof parent !== 'string') continue
		const list = groups.get(parent)
		if (list) list.push(rule)
		else groups.set(parent, [rule])
	}
	return new Map([...groups].map(([parent, list]) => [parent, list.sort((a, b) => compareRules({ id: a.id, rank: a.data.rank }, { id: b.id, rank: b.data.rank })).map(ruleSummary)]))
}

/** 游標格式不對時丟出 {@link SemanticReadError}。 */
function parseCursor(cursor: string | undefined): Readonly<{ kind: OutlineKind; id: string }> | undefined {
	if (cursor === undefined) return undefined
	const [kind, id, ...rest] = cursor.split(':')
	if (rest.length > 0 || !(OUTLINE_KINDS as readonly string[]).includes(kind ?? '') || !isUuidV7(id))
		throw new SemanticReadError('semantic.invalid_cursor', 'cursor is the nextCursor of the previous page.')
	return { kind: kind as OutlineKind, id: id! }
}

function outlineEntry(kind: OutlineKind, read: StoredRead, rulesByParent: ReadonlyMap<string, readonly RuleSummary[]> | undefined): OutlineEntry {
	const data = read.data as Record<string, unknown>
	const ids = (value: unknown): readonly string[] | undefined => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
	return {
		kind,
		id: read.id,
		revision: read.revision,
		...(read.deleted ? { deleted: true as const } : {}),
		title: titleOf(kind, read.data),
		...(kind === 'story' ? { motivates: ids(data.motivates) ?? [] } : {}),
		...(kind === 'scenario' ? { demonstrates: ids(data.demonstrates) ?? [] } : {}),
		...(kind === 'feature' ? { rules: rulesByParent?.get(read.id) ?? [] } : {}),
		...(kind === 'noun' && typeof data.key === 'string' ? { key: data.key } : {}),
	}
}

export type SearchMatch = Readonly<{
	kind: SemanticReadKind
	id: string
	/** 資源的 title（Lifecycle 是主體的 title），或 Rule 的 statement。 */
	label: string
	/** 符合的欄位（JSON pointer，相對於節點）。 */
	fields: readonly string[]
	resource: SemanticResourceRef
}>

/** `diagnostics`：讀不懂、所以略過的檔案。 */
export type SemanticSearch = Readonly<{ matches: readonly SearchMatch[]; truncated: boolean; diagnostics: readonly Diagnostic[] }>

export type SearchOptions = Readonly<{ query: string; kinds?: readonly SemanticReadKind[]; limit?: number }>

/**
 * 在節點的文字欄位裡找子字串（不分大小寫）：title、summary、actor、goal、value、statement、步驟文字、notes，名詞的 `key` 和
 * `definition` 的文字（F-02）；Lifecycle 是主體的 title、summary、事件的 title、狀態的敘述和 notes（`fields` 是 `/subject/title`、
 * `/events/<事件>/title`、`/states/<key>/narrative` 這類位置）。不列出實際上已軟刪除的資源（D58；Rule 包括所屬的 Feature 已軟刪除）。
 * 結果依種類（Story、Feature、Rule、Scenario、名詞、Lifecycle）、ID 排列，超過 `limit` 時 `truncated`。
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
	let deletedFeatures: ReadonlySet<string> | undefined
	for (const kind of SEMANTIC_RESOURCE_KINDS) {
		if (!wanted(kind)) continue
		if (kind === 'rule') deletedFeatures ??= new Set((await readEach(source, 'feature', skipped)).filter(read => read.deleted).map(read => read.id))
		for (const read of await readEach(source, kind, skipped)) {
			if (read.deleted || (kind === 'rule' && deletedFeatures!.has(String(read.data[RULE_PARENT_FIELD])))) continue
			const data = read.data as Record<string, unknown>
			const fields = textFields(data, needle, ['key', 'title', 'summary', 'actor', 'goal', 'value', 'statement', 'notes'])
			if (Array.isArray(data.steps)) {
				for (const [index, step] of data.steps.entries()) {
					if (isRecord(step) && typeof step.text === 'string' && step.text.toLowerCase().includes(needle)) fields.push(`/steps/${index}/text`)
				}
			}
			// 名詞的 `definition`（片段陣列）：比對接起來的文字，符合時位置是整個欄位（跨片段的符合也找得到）。
			if (kind === 'noun' && fragmentsText(data.definition).toLowerCase().includes(needle)) fields.push('/definition')
			const resource = refOf(kind, read)
			if (fields.length > 0 && !push({ kind, id: read.id, label: kind === 'rule' ? String(data.statement) : resource.title, fields, resource })) return { matches, truncated, diagnostics: skipped }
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

/** 資源的 title：語意節點的 `title`（Rule 沒有 title，用 statement 的第一行），Lifecycle 的 `subject.title`。 */
function titleOf(kind: SemanticStoredKind, data: JsonObject): string {
	if (kind === 'rule') return typeof data.statement === 'string' ? statementLabel(data.statement) : ''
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
	readonly code: 'semantic.invalid_cursor' | 'semantic.node_not_found' | 'semantic.unreadable_resource' | 'semantic.name_ambiguous'

	constructor(code: SemanticReadError['code'], message: string) {
		super(message)
		this.name = 'SemanticReadError'
		this.code = code
	}
}
