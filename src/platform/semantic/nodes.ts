import type { ResourceRevision } from '../../application/dto/revisions'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence, ResourceWriteResult, StoredDocument, StoredResource } from '../../persistence/file-native'
import { normalizeDecisionTable, type StoredDecisionTable } from './decision-table'
import { normalizeExamples, type ExampleNumericLookup, type StoredExamples } from './examples'
import { normalizeRuleExpression, type StoredRuleExpression } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { normalizeFragments, stripOutputFields, type Fragment } from './fragments'
import { INITIAL_FIELD, normalizeInitial } from './noun-state'
import { normalizeStoredNounType, type StoredNounType } from './noun-type'
import { withDefaultLists, type OperationInput } from './operation'
import { compareRules, isRank, rankBetween } from './rule-rank'
import {
	mapFragmentSlots,
	FEATURE_CHAPTER_FIELD,
	RULE_PARENT_FIELD,
	SemanticValidationError,
	validateSemanticData,
	type SemanticData,
	type SemanticResourceKind,
} from './schema'

/**
 * 語意節點的讀寫（P1-01、F-01）：給服務內部和測試用，在一個儲存引擎實例（變更集的 worktree）上執行；MCP 的批次寫入工具和讀取工具
 * 是 P1-03（`batch.ts`、`reads.ts`），寫入也經過這裡的 {@link prepareSemanticData}。寫入照儲存引擎的 revision CAS（D134），內容檢查
 * 由集合登記的 `validate` 在獨占鎖裡做（`collections.ts`）。
 *
 * - **內部 ID 一律由工具配發**（D57、D134，11 §2）：節點的 ID 由儲存引擎配發，檔名就是 ID。D321 之後 Rule 是自己的資源，沒有內嵌
 *   節點的 ID、省略和刪除標記的規則。
 * - **Rule 的位置**（11 §2〔推得：D321〕）：`parent` 和 `rank` 是位置。建立時呼叫端寫 `parent`，不寫 `rank`（工具配發，`rule-rank.ts`）；
 *   改寫是整份內容取代，但位置只能用搬移改（批次寫入的 `move`）：內容裡省略 `parent`、`rank` 就沿用目前的值，寫了就要和目前的值相同
 *   （讀到的內容原樣寫回可以），不同時拒絕（`semantic.position_changed`）。這裡的單一寫入只把新的 Rule 加在同一個 Feature 的最後；
 *   指定位置、搬移和重新配發排序鍵在批次寫入。
 * - **正規化**：關係目標依 ID 排序（目標是集合，順序沒有意義；spec-tool 也排序），所以同樣的內容寫出同樣的位元組；
 *   `uiNotNeeded: false`、`normalizationNotNeeded: false` 等於沒有寫，Scenario 省略的 `given`、操作的結果省略的 `changes` 存成空陣列。重複的目標不合併，照 D250 拒絕。片段陣列（Rule 的
 *   `statement`、名詞的 `definition`，F-03；Scenario 每一步的 `text`，F-06）相鄰的
 *   文字片段合併、空字串的片段拿掉，引用片段上讀取的輸出欄位忽略（21 §2〔推得：D258、D324〕）。這裡只收片段陣列：字串加上
 *   `{{ref:…}}` 的寫法只在 MCP 批次寫入的輸入邊界轉換（`batch.ts`，D342）。診斷的 `path` 一律對應呼叫端寫的位置：內容本身的檢查在排序和合併之前做，儲存引擎回報的關係種類錯誤換回
 *   排序前的位置。
 */

/** 寫入的內容：和儲存的格式相同；Rule 和 Feature 不寫 `rank`、Rule 改寫時可以省略 `parent`，`uiNotNeeded`、`normalizationNotNeeded` 可以是 `false`。 */
export type SemanticInput = Readonly<{
	story: SemanticData['story']
	feature: Omit<SemanticData['feature'], 'rank'> & Readonly<{ rank?: string }>
	rule: Omit<SemanticData['rule'], 'parent' | 'rank' | 'uiNotNeeded' | 'normalizationNotNeeded'> & Readonly<{ parent?: string; rank?: string; uiNotNeeded?: boolean; normalizationNotNeeded?: boolean }>
	scenario: Omit<SemanticData['scenario'], 'given'> & Readonly<{ given?: SemanticData['scenario']['given'] }>
	noun: SemanticData['noun']
	operation: OperationInput
}>

/** 讀到的節點；`diagnostics` 是內容本身的檢查結果，只有繞過服務修改過的檔案才會不是空的。 */
export type SemanticNodeRead<Kind extends SemanticResourceKind> = StoredResource<SemanticData[Kind] & JsonObject> & Readonly<{ kind: Kind; diagnostics: readonly Diagnostic[] }>

export type SemanticWriteResult<Kind extends SemanticResourceKind> =
	| Readonly<{ ok: true; id: string; revision: ResourceRevision; data: SemanticData[Kind] }>
	| Extract<ResourceWriteResult, { ok: false }>

/**
 * 建立一個語意節點；ID 由工具配發。Rule 加在同一個 Feature（`parent`）最後、Feature 加在所有 Feature 最後（都不看
 * 已軟刪除的），所以不論屬於哪一章都在那一組的最後（D460）。內容不合法時丟出
 * {@link SemanticValidationError}。
 */
export async function createSemanticNode<Kind extends SemanticResourceKind>(engine: FileNativePersistence, kind: Kind, input: SemanticInput[Kind]): Promise<Readonly<{ id: string; revision: ResourceRevision; data: SemanticData[Kind] }>> {
	let rank: string | undefined
	const parent = isRecord(input) ? (input as Readonly<Record<string, unknown>>)[RULE_PARENT_FIELD] : undefined
	if (kind === 'rule' && typeof parent === 'string') {
		const siblings = await rulesOf(engine, parent)
		rank = rankAfter(siblings.at(-1))
		if (rank === undefined) throw new SemanticValidationError('The Rule cannot be appended without reassigning the order keys of its siblings.', [{ code: 'semantic.rank_exhausted', path: '', message: 'The order keys of this Feature\'s Rules need to be reassigned; add the Rule with the batch write (write_semantic_nodes), which does that (11 §2).' }])
	}
	if (kind === 'feature') {
		rank = rankAfter((await readableNodes(engine, 'feature')).filter(item => !item.deleted).sort((a, b) => compareRules({ id: a.id, rank: a.data.rank }, { id: b.id, rank: b.data.rank })).at(-1))
		if (rank === undefined) throw new SemanticValidationError('The Feature cannot be appended without reassigning the order keys of the others.', [{ code: 'semantic.rank_exhausted', path: '', message: 'The order keys of the Features need to be reassigned; add the Feature with the batch write (write_semantic_nodes), which does that (11 §6, D460).' }])
	}
	const prepared = prepare(kind, input, undefined, rank === undefined ? {} : { rank })
	const created = await prepared.write(() => engine.collection(kind).create(prepared.data))
	return { id: created.id, revision: created.revision, data: prepared.data as unknown as SemanticData[Kind] }
}

/**
 * 以 revision CAS 改寫一個語意節點（整份內容取代；Rule 的位置照檔頭的規則）。和儲存引擎的順序相同：不存在時丟出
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
	const prepared = prepare(kind, input.data, current, {})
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
		/** 每個資源檔的內容戳記（選用；名稱空間依它快取，`names.ts`）。 */
		stamps?(): Promise<ReadonlyMap<string, string>>
	}>
	/** 內容不會變、沒有讀不懂的檔案的來源（選用；衍生索引）：第一次用 `build` 建，之後給同一份。 */
	world?(build: () => Promise<ExpressionWorld>): Promise<ExpressionWorld>
	/** 章的清單（選用；`semantic/chapters.json`，D460）：檔案不存在或讀不懂時是 `undefined`。 */
	chapters?(): Promise<StoredDocument | undefined>
	/** Asset 的 ID 和中繼資料（選用；片段陣列的顯示用來認出指向 Asset 的引用，F-03，`fragment-display.ts`）。 */
	assets?: Readonly<{
		ids(): Promise<readonly string[]>
		read(id: string): Promise<Readonly<{ deleted: boolean; metadata: Readonly<{ name: string }> }> | undefined>
	}>
}>

/** 讀一個語意節點，包括已軟刪除的節點本身；不存在時是 `undefined`。 */
export async function readSemanticNode<Kind extends SemanticResourceKind>(source: SemanticSource, kind: Kind, id: string): Promise<SemanticNodeRead<Kind> | undefined> {
	const stored = await source.collection(kind).read(id) as StoredResource<SemanticData[Kind] & JsonObject> | undefined
	return stored && present(kind, stored)
}

/** 依 ID 列出一種語意節點；已軟刪除的節點預設不列出（D58）。 */
export async function listSemanticNodes<Kind extends SemanticResourceKind>(source: SemanticSource, kind: Kind, options: Readonly<{ includeDeleted?: boolean }> = {}): Promise<readonly SemanticNodeRead<Kind>[]> {
	const stored = await source.collection(kind).list(options) as readonly StoredResource<SemanticData[Kind] & JsonObject>[]
	return stored.map(item => present(kind, item))
}

/**
 * 一個 Feature 的 Rule，依 `rank` 再依 ID 排序（11 §2，`rule-rank.ts`）。預設不列出自己帶刪除標記的 Rule；Feature 本身已軟刪除時
 * 它的 Rule 實際上都算已刪除，那由呼叫端判斷（這裡不讀 Feature）。讀不懂的 Rule 檔案略過（逐一讀，{@link SemanticSource.collection}
 * 的 `ids`），由 validate 標出（D110）。
 */
export async function rulesOf(source: SemanticSource, featureId: string, options: Readonly<{ includeDeleted?: boolean }> = {}): Promise<readonly SemanticNodeRead<'rule'>[]> {
	const found: SemanticNodeRead<'rule'>[] = []
	for (const rule of await readableRules(source)) {
		if (rule.data[RULE_PARENT_FIELD] === featureId && (options.includeDeleted === true || !rule.deleted)) found.push(rule)
	}
	return found.sort((a, b) => compareRules({ id: a.id, rank: a.data.rank }, { id: b.id, rank: b.data.rank }))
}

/** 所有讀得懂的 Rule（包括已軟刪除的），依 ID 排序；讀不懂的檔案略過。 */
export function readableRules(source: SemanticSource): Promise<readonly SemanticNodeRead<'rule'>[]> {
	return readableNodes(source, 'rule')
}

/** 排在 `last` 後面的鍵；`last` 存在但沒有合法的鍵時是 undefined（要重新配發，交給批次寫入），不能當成沒有兄弟。 */
function rankAfter(last: Readonly<{ data: Readonly<{ rank: unknown }> }> | undefined): string | undefined {
	if (last === undefined) return rankBetween(undefined, undefined)
	return isRank(last.data.rank) ? rankBetween(last.data.rank, undefined) : undefined
}

async function readableNodes<Kind extends SemanticResourceKind>(source: SemanticSource, kind: Kind): Promise<readonly SemanticNodeRead<Kind>[]> {
	const result: SemanticNodeRead<Kind>[] = []
	for (const id of await source.collection(kind).ids()) {
		let read: SemanticNodeRead<Kind> | undefined
		try { read = await readSemanticNode(source, kind, id) }
		catch (error) {
			if (error instanceof PersistenceError) continue
			throw error
		}
		if (read) result.push(read)
	}
	return result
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

function present<Kind extends SemanticResourceKind>(kind: Kind, stored: StoredResource<SemanticData[Kind] & JsonObject>): SemanticNodeRead<Kind> {
	return { ...stored, kind, diagnostics: validateSemanticData(kind, stored.data, { id: stored.id }) }
}

type Prepared = Readonly<{
	data: JsonObject
	/** 執行儲存引擎的寫入；它回報的內容錯誤換回呼叫端寫的位置。 */
	write: <Result>(run: () => Promise<Result>) => Promise<Result>
}>

/**
 * 準備內容時由工具給的位置（F-01；11 §2）：建立 Rule 時配發的 `rank`；搬移時新的 `parent` 和 `rank`。給了就以它為準，呼叫端內容裡的
 * `parent`、`rank` 照檔頭的規則比對（搬移時批次寫入不把它們放進內容）。
 */
/** 工具給的位置：Rule 的 `parent`、`rank`；Feature 的 `chapter`（`null` 是搬到「未分章」）、`rank`（D460）。 */
/** `exampleNumeric`：例子表的欄是不是數值（{@link normalizeExamples}；批次寫入由名詞查）。 */
/** `claims`：主張開放了沒有（`schema.ts` 的同名選項，17 §9.1）。 */
/** `decidesOutcome`：Rule 的決策表（還沒放回內容的）有沒有結果的輸出（`schema.ts` 的同名選項，D489 (1)）。 */
export type SemanticPrepareOptions = Readonly<{ parent?: string; rank?: string; chapter?: string | null; exampleNumeric?: ExampleNumericLookup; decidesOutcome?: boolean; claims?: boolean }>

/** {@link prepareSemanticData} 的結果：正規化之後要寫的內容，以及把內容裡的位置換回呼叫端寫的位置的函式。 */
export type PreparedSemanticData = Readonly<{ data: JsonObject; mapPath: (path: string) => string }>

/**
 * 準備一份要寫入的語意節點內容（批次寫入用；單一寫入的 {@link createSemanticNode}、{@link updateSemanticNode} 走同一段程式）：Rule 的
 * 位置、檢查內容本身、正規化。`current` 是改寫前的版本（建立時是 undefined）。內容不合法時丟出 {@link SemanticValidationError}，診斷的
 * 位置是呼叫端寫的位置。
 */
export function prepareSemanticData(kind: SemanticResourceKind, input: unknown, current: Readonly<{ id: string; data: JsonObject }> | undefined, options: SemanticPrepareOptions = {}): PreparedSemanticData {
	const prepared = prepareWith(kind, input, current, options)
	return { data: prepared.data, mapPath: prepared.remap }
}

function prepare(kind: SemanticResourceKind, input: unknown, current: StoredResource | undefined, options: SemanticPrepareOptions): Prepared {
	const prepared = prepareWith(kind, input, current, options)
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

/** Rule 的位置、檢查內容本身、正規化。檢查在排序之前做，診斷的位置就是呼叫端寫的位置。 */
function prepareWith(kind: SemanticResourceKind, input: unknown, current: Readonly<{ id: string; data: JsonObject }> | undefined, options: SemanticPrepareOptions): Readonly<{ data: JsonObject; remap: (path: string) => string }> {
	if (!isRecord(input)) throw new SemanticValidationError(`The ${kind} is not a JSON object.`, [{ code: 'semantic.invalid_value', path: '', message: 'A semantic node is a JSON object.' }])
	const data: Record<string, unknown> = { ...input }
	if (kind === 'rule') {
		const issues = rulePosition(data, input, current, options)
		if (issues.length > 0) throw new SemanticValidationError('The Rule\'s position cannot be written as given.', issues)
		if (data.uiNotNeeded === false) delete data.uiNotNeeded
		if (data.normalizationNotNeeded === false) delete data.normalizationNotNeeded
	}
	if (kind === 'feature') {
		const issues = featurePosition(data, input, current, options)
		if (issues.length > 0) throw new SemanticValidationError('The Feature\'s position cannot be written as given.', issues)
	}
	// 片段陣列（F-03、F-06，`fragments.ts`）：讀取時加在引用片段上的輸出欄位忽略（21 §2：讀到的內容可以原樣寫回）。
	Object.assign(data, mapFragmentSlots(kind, data, stripOutputFields))
	// 寫入時省略的 `given` 等於空陣列（11 §2〔推得：D331〕）：在檢查之前補上，存檔一定有三段，省略和寫空陣列存成同樣的位元組。
	if (kind === 'scenario' && !Object.hasOwn(data, 'given')) data.given = []
	// 操作省略的 `params`、`changes` 等於空陣列（11 §2〔共識：D552〕，比照 `given`）。
	if (kind === 'operation') withDefaultLists(data)
	// 只拒絕 A 級（無法存放，21 §4「問題的分級」，D472）；B 級照樣寫入，寫入的回應附診斷、validate 報 error。
	const local = validateSemanticData(kind, data, { ...(current ? { id: current.id } : {}), scope: 'storage', ...(options.decidesOutcome === undefined ? {} : { decidesOutcome: options.decidesOutcome }), ...(options.claims === undefined ? {} : { claims: options.claims }) })
	if (local.length > 0) throw new SemanticValidationError(`The ${kind} is not valid.`, local)
	// 片段陣列的正規化（21 §2〔推得：D324〕）：檢查過之後才合併，片段的位置不變，診斷的位置照呼叫端寫的。
	Object.assign(data, mapFragmentSlots(kind, data, value => normalizeFragments(value as readonly Fragment[])))
	// 數值寫成正規形式（D369）：名詞型別的範圍、公式型別的範圍和字面值（W-03d）。
	if (kind === 'noun' && isRecord(data.type)) data.type = normalizeStoredNounType(data.type as unknown as StoredNounType) as unknown as JsonObject
	if (kind === 'noun' && isRecord(data.type) && Object.hasOwn(data, INITIAL_FIELD)) data.initial = normalizeInitial(data.initial, data.type as unknown as StoredNounType)
	if (kind === 'rule' && isRecord(data.expression)) data.expression = normalizeRuleExpression(data.expression as unknown as StoredRuleExpression)
	if (kind === 'rule' && isRecord(data.decisionTable)) data.decisionTable = normalizeDecisionTable(data.decisionTable as unknown as StoredDecisionTable)
	// 例子表的數值轉成正規形式（W-03f，D369）。
	if (kind === 'scenario' && isRecord(data.examples)) data.examples = normalizeExamples(data.examples as unknown as StoredExamples, options.exampleNumeric)
	// 關係目標排序，記下每個位置原本在哪裡。
	const orders = new Map<string, readonly number[]>()
	for (const relation of ['motivates', 'demonstrates', 'constrains', 'derivedFrom']) {
		if (!Array.isArray(data[relation])) continue
		const value = data[relation] as string[]
		const order = value.map((_, index) => index).sort((left, right) => value[left]! < value[right]! ? -1 : value[left]! > value[right]! ? 1 : left - right)
		data[relation] = order.map(index => value[index]!)
		orders.set(`/${relation}`, order)
	}
	const remap = (path: string): string => {
		const match = /^(.*)\/(\d+)$/u.exec(path)
		const order = match ? orders.get(match[1]!) : undefined
		return order && match ? `${match[1]}/${order[Number(match[2])] ?? match[2]}` : path
	}
	return { data: data as JsonObject, remap }
}

/**
 * Rule 的 `parent`、`rank`（檔頭「Rule 的位置」）：工具給的值優先；改寫時沒有給就沿用目前的值。呼叫端在內容裡寫的值要和最後的值
 * 相同，建立時不能寫 `rank`。
 */
/**
 * Feature 的 `chapter`、`rank`（11 §6「章」〔共識：D460〕，比照 Rule 的 `parent`、`rank`）：建立時不能寫 `rank`（工具配發），`chapter` 照
 * 寫的；改寫時工具給的值優先，沒有給就沿用目前的值，呼叫端在內容裡寫的值要和最後的值相同，改位置用 `move`。
 */
function featurePosition(data: Record<string, unknown>, input: Readonly<Record<string, unknown>>, current: Readonly<{ data: JsonObject }> | undefined, options: SemanticPrepareOptions): Diagnostic[] {
	const issues: Diagnostic[] = []
	if (!current) {
		if (Object.hasOwn(input, 'rank'))
			issues.push({ code: 'semantic.rank_assigned_by_tool', path: '/rank', message: 'rank is assigned by the tool from the place (first, last, before or after a Feature of the same chapter); leave it out (11 §6, D460).' })
		if (options.rank !== undefined) data.rank = options.rank
		return issues
	}
	const given: Readonly<Record<string, string | undefined>> = { [FEATURE_CHAPTER_FIELD]: options.chapter === undefined ? undefined : options.chapter ?? '', rank: options.rank }
	for (const key of [FEATURE_CHAPTER_FIELD, 'rank'] as const) {
		const forced = given[key]
		const value = forced === undefined ? current.data[key] : forced === '' ? undefined : forced
		if (Object.hasOwn(input, key) && forced === undefined && input[key] !== value)
			issues.push({ code: 'semantic.position_changed', path: `/${key}`, message: `${key} is the Feature's position; change it with op: move (to another chapter or another place), not with an update (11 §6, D460).` })
		if (value === undefined) delete data[key]
		else data[key] = value
	}
	return issues
}

function rulePosition(data: Record<string, unknown>, input: Readonly<Record<string, unknown>>, current: Readonly<{ data: JsonObject }> | undefined, options: SemanticPrepareOptions): Diagnostic[] {
	const issues: Diagnostic[] = []
	if (!current) {
		if (Object.hasOwn(input, 'rank'))
			issues.push({ code: 'semantic.rank_assigned_by_tool', path: '/rank', message: 'rank is assigned by the tool from the position (first, last, before or after a Rule); leave it out (11 §2).' })
		if (options.parent !== undefined) data[RULE_PARENT_FIELD] = options.parent
		if (options.rank !== undefined) data.rank = options.rank
		return issues
	}
	for (const key of [RULE_PARENT_FIELD, 'rank'] as const) {
		const value = options[key] ?? current.data[key]
		if (Object.hasOwn(input, key) && options[key] === undefined && input[key] !== value)
			issues.push({ code: 'semantic.position_changed', path: `/${key}`, message: `${key} is the Rule's position; change it with op: move (to another Feature or another place), not with an update (11 §2).` })
		if (value === undefined) delete data[key]
		else data[key] = value
	}
	return issues
}
