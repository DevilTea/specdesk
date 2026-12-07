import type { ResourceRevision } from '../../application/dto/revisions'
import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { BatchOperation, FileNativePersistence, StoredResource } from '../../persistence/file-native'
import { lifecycleDigest, prepareLifecycleData } from './lifecycle'
import { checkLifecycle, type LifecycleFinding } from './lifecycle-check'
import { MAX_LIFECYCLE_RENAMES, referencesLifecycle, renameLifecycle, renameNodeReferences, renameScenarioReferences, type LifecycleRename } from './lifecycle-rename'
import { prepareSemanticData, type SemanticPrepareOptions } from './nodes'
import {
	DERIVED_FROM_FIELD,
	EMBEDDED_FIELDS,
	LIFECYCLE_RESOURCE_KIND,
	SCENARIO_FIXTURES_FIELD,
	SEMANTIC_RESOURCE_KINDS,
	SemanticValidationError,
	type EmbeddedNodeKind,
	type LifecycleResourceKind,
	type SemanticNodeKind,
	type SemanticRelation,
	type SemanticResourceKind,
	type SemanticStoredKind,
} from './schema'
import { replaceTextRefAliases, textRefCount } from './text-refs'

/**
 * 語意節點的批次寫入（P1-03；24 §1「語意節點的批次寫入工具」，D67、D250；11 §2「內嵌節點的 ID 和刪除」，D134、D252、D165）。
 * MCP 工具（`write_semantic_nodes`，`src/mcp/tools.ts`）透過變更集服務（`src/server/projects/semantic.ts`）在變更集的 worktree
 * 上呼叫 {@link applySemanticBatch}。
 *
 * **一次呼叫是一個交易**：所有操作先依序套在記憶體裡的版本上（每個資源一份），每一步都經過 `nodes.ts` 的
 * {@link prepareSemanticData}（內嵌 ID 由工具配發、排序、省略和刪除的規則和單一寫入相同）；全部成功之後，每個改到的資源變成
 * 儲存引擎批次寫入（`writeBatch`）的一個操作，透過交易日誌一次套用（20 §7），崩潰後照日誌復原。任何一步失敗，包括儲存引擎的
 * 內容檢查和 revision 比對，整批都不寫入。儲存引擎在整批算好之後才做內容檢查，每個資源看到的是整批寫入之後的狀態，所以
 * 搬移的來源和目的地不論誰先寫都不會被當成重複的 ID。
 *
 * **操作**（`op`；ID 的位置都可以寫同一批的暫時代號）：
 * - `create`：建立 Story、Feature、Contract、Scenario（`data` 和儲存格式相同，內嵌節點不帶 `id`），或在既有的 Feature、Contract
 *   （`owner`）最後加一條 Rule、Clause。`alias` 替新節點取暫時代號；Feature、Contract 的內嵌節點也可以各自帶 `alias`。
 * - `update`：資源是整份內容取代（`nodes.ts` 的規則：內嵌節點帶 `id` 保留，沒有 `id` 是新的，省略沒有刪除的節點時拒絕
 *   `semantic.embedded_node_omitted`）；Rule、Clause 是這個節點的內容取代（ID 不變）。
 * - `delete`、`restore`：資源照 D58 軟刪除、復原；Rule、Clause 照 D252 帶刪除標記留在檔案裡、用同一個 ID 復原。
 * - `move`：把 Rule、Clause 搬到另一個 Feature 或 Contract（`to`），ID 不變（11 §2，沿用 spec-tool 的 reparent、promote、
 *   demote）。目的地的種類決定節點的種類：搬到 Contract 的 Rule 變成 Clause，反之亦然。搬移不是刪除：來源檔案裡不留刪除標記，
 *   節點加在目的地的最後（spec-tool）。
 *   - Rule → Clause：`constrains` 是轉成的 Clause 自己的範圍（省略時沿用 Contract 的範圍，spec-tool 的 `relations.constrains`）。
 *     其他節點原本指向它、轉換之後種類不再允許的關係（例如 Clause 的 `constrains`）照樣留著，照 D110 只產生診斷，不擋這次
 *     寫入（11 §2〔推得：D110、D250〕；儲存引擎只拒絕這次新加的關係，見 `schema.ts` 的 `checkRelationKinds`）。這一點和
 *     spec-tool 的 promote（拒絕）不同。
 *   - Clause → Rule：Clause 有自己的 `constrains` 時要帶 `dropConstrains: true` 才拿掉（spec-tool 的 demote 要明確的空關係）。
 *   - Rule 的 `uiNotNeeded`（D84）、`definition`（D280）在 Clause 沒有對應的欄位，帶著它們的 Rule 不能轉成 Clause（RFC 沒有規定，
 *     先拒絕，見回報）；
 *     兩種節點都有的欄位（`statement`、`notes`，以及之後加上的共同欄位）原樣帶過去，只處理單邊才有的欄位。已刪除的節點要先
 *     復原才能搬（同上，先拒絕）。
 * - `relate`：在 `motivates`（Story）、`demonstrates`（Scenario）、`constrains`（Contract、Clause）、`derivedFrom`（四種資源和 Lifecycle，P1-09；拿掉最後一個目標時
 *   整個欄位拿掉）加上或拿掉目標；加上已經有的
 *   目標、拿掉沒有的目標都拒絕。Clause 本來沒有 `constrains` 時，加上目標就是寫自己的範圍（完整取代 Contract 的範圍，11 §2）。
 * - **重複的內嵌節點 ID**（D255：兩個檔案有同一個 ID，例如兩個變更集各自搬了同一條 Rule）：直接操作這個 ID 時要用 `owner` 指定
 *   是哪一份，沒有指定時拒絕（`semantic.ambiguous_node`）。`delete` 一份、而別的檔案還有沒刪除的一份時，直接從這個檔案拿掉，
 *   不留刪除標記；最後一份照 D252 軟刪除。兩個檔案在重複的狀態下都照樣寫得進去（只拒絕這次新加的重複，`collections.ts`）。
 * - **上限**：一批最多 {@link MAX_SEMANTIC_BATCH_OPERATIONS} 個操作、{@link MAX_SEMANTIC_BATCH_TARGETS} 個關係目標（包括範例資料的引用和
 *   statement 裡不同的 `{{ref:…}}`）、{@link MAX_SEMANTIC_BATCH_LIFECYCLES} 份 Lifecycle，
 *   `expectedRevisions` 最多是操作數的兩倍再加 100；單一關係最多 1000 個目標，一個 Feature、Contract 最多 1000 個內嵌節點
 *   （`schema.ts`）。
 *
 * **暫時代號**（24 §1、D250）：`tmp:` 開頭，例如 `tmp:feature1`。交易一開始先替每個代號配發 ID（D134），再把所有寫內部 ID
 * 的位置（操作的 `id`、`owner`、`to`、`add`、`remove`、`constrains`，`data` 裡的關係、內嵌節點的 `id`、決策表條件的
 * `lifecycleId`、Rule 和 Clause 的 `anchors[].lifecycleId`、Scenario 的 `eventPath.lifecycleId`、`fixtures`）換成 ID，所以代號可以寫在定義它的操作之前（關係的目標、`lifecycleId`）；直接操作一個節點（`update`、`move`
 * 的 `id` 等）時，它要在這一步之前已經建立。代號重複、用了沒有定義的代號時整批拒絕；在建立它的操作之前就直接操作它，回
 * `semantic.alias_used_before_create`。真正的 ID 一律是 UUIDv7，不會和 `tmp:` 代號混淆。回應附上代號 → ID 的對照表。之後的
 * 工作項目加上寫內部 ID 的欄位（錨點、`{{ref:…}}`）時，要一起加進 {@link resolveAliases} 的換代號位置，代號才會
 * 在內容檢查之前換掉。Rule、Clause 的 `statement` 裡的 `{{ref:tmp:…}}`（P1-05，`text-refs.ts`）也在這一步換成
 * `{{ref:<ID>}}`，沒有定義的代號一樣整批拒絕（`semantic.alias_undefined`，位置是那個 `statement`）。
 *
 * **`expectedRevisions`**：每個這一批會改到的既有資源都要帶讀到的 revision（以資源 ID 為 key；Rule、Clause 用所在的 Feature、
 * Contract），沒帶或不是目前的 revision 都拒絕（`ExpectedRevisionMutation`、spec-tool）。衝突中的資源在 worktree 裡是目標分支的
 * 版本，所以照樣要帶它的 revision，帶我方的舊 revision 拒絕並標出衝突（D230）。也可以帶沒有改到的資源，當作「讀到的內容沒有變」
 * 的前提；`expectedRevisions` 最多 {@link maxExpectedRevisions}（操作數的兩倍、再加 100 個這種前提）。
 *
 * **不擋寫入的**（D110）：關係的目標不存在、已軟刪除。這一批裡的其他問題照 11 §2、D250 在寫入時拒絕。
 *
 * **Lifecycle**（P1-17；24 §1 第 1 階段補充：「操作種類加上 Lifecycle 的建立、修改、軟刪除」）：`create` 的 `kind: 'lifecycle'`
 * （`data` 是 `lifecycle.ts` 的格式，可以帶 `alias`，同一批的決策表條件用代號寫 `lifecycleId`）、`update`（整份內容取代）、
 * `delete`、`restore`；`move` 不適用，`relate` 只有 `derivedFrom`（P1-09）。內容檢查的錯誤和 `define()` 的 error 讓整批失敗（`semantic.invalid_node`，位置是
 * `/operations/<i>/data/...`）；`define()` 的 warning、assertion FAIL 和「檢查沒有完成」不擋寫入，附在回應的 `diagnostics`
 * （D241，11 §7.4）。一批裡建立或改寫的每一份 Lifecycle 都附上，內容和原本相同、沒有產生寫入時也附上。
 */

/** 暫時代號的格式（24 §1、D250）。 */
export const SEMANTIC_ALIAS_PATTERN = /^tmp:[A-Za-z0-9][\w.-]{0,63}$/u
const ALIAS_PREFIX = 'tmp:'

/** 一批最多幾個操作（防止一次呼叫佔住 worktree 太久；MCP 的請求另有 4 MiB 的上限）。 */
export const MAX_SEMANTIC_BATCH_OPERATIONS = 200

/**
 * 一批裡所有寫關係目標的位置加起來最多幾個（`data` 裡的關係、`add`、`remove`、`constrains`）。單一關係另有
 * `MAX_RELATION_TARGETS`（`schema.ts`，每一條寫入路徑都檢查）。都是實作的上限，不是規格（P1-03 review）。
 */
export const MAX_SEMANTIC_BATCH_TARGETS = 10_000

/**
 * 一批最多改到幾份 Lifecycle（建立、改寫、軟刪除、復原都算，同一份算一次）。每一份建立或改寫的 Lifecycle 都要在儲存引擎的獨占
 * 鎖裡跑帶預算的 `define()`（`lifecycle-check.ts`，滿載約 0.1 秒），回應前再跑 `verifyAssertions`；沒有上限時一批 200 個操作
 * 可能佔住鎖幾十秒。超過時整批拒絕（`semantic.batch_too_many_lifecycles`）。實作的上限，不是規格。開發機上實測一批 20 份：每份都
 * 在探索時用完 `define()` 預算約 2.7 秒，每份都完整檢查（含 assertion）約 2.5 秒，試作的最終模型約 0.7 秒；寫入時的 `define()`
 * 結果在同一批的回應沿用（`lifecycle-check.ts`），不會跑兩次。
 */
export const MAX_SEMANTIC_BATCH_LIFECYCLES = 20

type Data = Readonly<Record<string, unknown>>

/** 批次寫入操作的節點種類：六種語意節點和 Lifecycle（P1-17）。 */
export type SemanticBatchKind = SemanticNodeKind | LifecycleResourceKind

export type SemanticOperation =
	| Readonly<{ op: 'create'; kind: SemanticBatchKind; alias?: string; owner?: string; data: Data }>
	| Readonly<{ op: 'update'; id: string; owner?: string; data: Data }>
	| Readonly<{ op: 'delete' | 'restore'; id: string; owner?: string }>
	| Readonly<{ op: 'move'; id: string; owner?: string; to: string; constrains?: readonly string[]; dropConstrains?: boolean }>
	| Readonly<{ op: 'relate'; id: string; owner?: string; relation: SemanticRelation; add?: readonly string[]; remove?: readonly string[] }>

export type SemanticBatchInput = Readonly<{
	operations: readonly SemanticOperation[]
	expectedRevisions?: Readonly<Record<string, string>>
}>

export type SemanticBatchOptions = Readonly<{
	/** 變更集裡衝突中的語意資源的 ID（D230）。 */
	conflicted?: ReadonlySet<string>
	/**
	 * 改名用（D286）：衝突中的語意資源在這個變更集那一邊（`oursCommit`）的版本有沒有引用要改名的 Lifecycle，以資源 ID 為 key。
	 * 變更集服務從 Git 讀；沒有列出的當成沒有引用。
	 */
	conflictedOurs?: ReadonlyMap<string, ConflictedOursReference>
}>

/** 衝突中的資源在我方版本對 Lifecycle 的引用：有引用、讀不出來、沒有引用。 */
export type ConflictedOursReference = 'references' | 'unreadable' | 'none'

/** 一個操作作用到的節點（Rule、Clause 帶所在的資源）。 */
export type SemanticOperationResult = Readonly<{
	index: number
	op: SemanticOperation['op']
	kind: SemanticBatchKind
	id: string
	owner?: Readonly<{ kind: SemanticStoredKind; id: string }>
	/** `delete` 拿掉的是重複的一份（同一個 ID 在別的檔案還有沒刪除的一份），沒有留刪除標記（D255）。 */
	removedDuplicate?: true
}>

export type SemanticBatchResult = Readonly<{
	/** 暫時代號 → 配發的 ID。 */
	aliases: Readonly<Record<string, string>>
	operations: readonly SemanticOperationResult[]
	/** 實際寫入的資源和寫入後的 revision；內容沒有改變的資源不列出。 */
	resources: readonly Readonly<{ kind: SemanticStoredKind; id: string; action: BatchOperation['action']; revision: ResourceRevision }>[]
	/**
	 * 不擋寫入的檢查結果（D241）：這一批建立或改寫的 Lifecycle 的 `define()` warning、assertion FAIL、「檢查沒有完成」
	 * （`lifecycle-check.ts`）。`path` 是資源內容裡的位置（`/model/...`），`resource` 是哪一份。
	 */
	diagnostics: readonly SemanticBatchDiagnostic[]
}>

export type SemanticBatchDiagnostic = LifecycleFinding & Readonly<{ resource: Readonly<{ kind: LifecycleResourceKind; id: string }> }>

export type SemanticBatchErrorCode =
	| 'semantic.invalid_batch'
	| 'semantic.invalid_node'
	| 'semantic.node_not_found'
	| 'semantic.resource_deleted'
	| 'semantic.revision_conflict'
	| 'semantic.unreadable_resource'
	| 'semantic.rename_conflicted'
	| 'semantic.rename_backup_too_large'

export const SEMANTIC_BATCH_ERROR_HTTP_STATUS: Readonly<Record<SemanticBatchErrorCode, number>> = Object.freeze({
	'semantic.invalid_batch': 400,
	'semantic.invalid_node': 400,
	'semantic.node_not_found': 404,
	'semantic.resource_deleted': 409,
	'semantic.revision_conflict': 409,
	'semantic.unreadable_resource': 409,
	'semantic.rename_conflicted': 409,
	'semantic.rename_backup_too_large': 409,
})

/** 整批拒絕：`diagnostics` 的位置對應請求（`/operations/<i>/…`、`/expectedRevisions/<id>`）。 */
export class SemanticBatchError extends Error {
	readonly code: SemanticBatchErrorCode
	readonly diagnostics: readonly Diagnostic[]

	constructor(code: SemanticBatchErrorCode, message: string, diagnostics: readonly Diagnostic[]) {
		super(message)
		this.name = 'SemanticBatchError'
		this.code = code
		this.diagnostics = diagnostics.length > 0 ? diagnostics : [{ code, path: '/', message }]
	}
}

/** 套用一批操作；整批成功才寫入。拒絕時丟出 {@link SemanticBatchError}。 */
export async function applySemanticBatch(engine: FileNativePersistence, input: SemanticBatchInput, options: SemanticBatchOptions = {}): Promise<SemanticBatchResult> {
	if (input.operations.length === 0 || input.operations.length > MAX_SEMANTIC_BATCH_OPERATIONS)
		throw invalid(`A batch has 1 to ${MAX_SEMANTIC_BATCH_OPERATIONS} operations.`, [{ code: 'semantic.batch_size', path: '/operations', message: `A batch has 1 to ${MAX_SEMANTIC_BATCH_OPERATIONS} operations; split larger work into several batches.` }])
	const targets = countTargets(input.operations)
	if (targets > MAX_SEMANTIC_BATCH_TARGETS)
		throw invalid('The batch names too many relation targets, example data references and statement references.', [{ code: 'semantic.batch_too_large', path: '/operations', message: `The batch names ${targets} relation targets, example data references and statement references ({{ref:…}}); a batch has at most ${MAX_SEMANTIC_BATCH_TARGETS}. Split it into several batches.` }])
	const revisionKeys = Object.keys(input.expectedRevisions ?? {}).length
	const maxRevisions = maxExpectedRevisions(input.operations.length)
	if (revisionKeys > maxRevisions)
		throw invalid('expectedRevisions names too many resources.', [{ code: 'semantic.too_many_revisions', path: '/expectedRevisions', message: `expectedRevisions has ${revisionKeys} entries; a batch of ${input.operations.length} operations takes at most ${maxRevisions} (two per operation for the resources it changes, plus ${EXTRA_EXPECTED_REVISIONS} unchanged ones as preconditions).` }])
	const generateId = () => engine.generateId()
	const resolved = resolveAliases(input.operations, generateId)
	const batch = new Batch(engine, generateId, resolved.carried, new Map([...resolved.aliases].map(([alias, id]) => [id, alias])))
	const results: SemanticOperationResult[] = []
	for (const [index, operation] of resolved.operations.entries()) results.push(await batch.apply(index, operation, resolved.assigned.get(index)))
	batch.checkLifecycleCount()
	const writes = await batch.plan(input.expectedRevisions ?? {}, options.conflicted ?? new Set())
	const resources = await batch.write(writes)
	return { aliases: Object.fromEntries(resolved.aliases), operations: results, resources, diagnostics: batch.lifecycleDiagnostics() }
}

/** `expectedRevisions` 裡沒有改到、只當前提的資源最多幾個（另外加上每個操作最多改到的兩個資源）。 */
export const EXTRA_EXPECTED_REVISIONS = 100

/** 一批 `count` 個操作的 `expectedRevisions` 最多幾個：一個操作最多改到兩個資源（搬移的來源和目的地），再加前提用的資源。 */
export function maxExpectedRevisions(count: number): number {
	return count * 2 + EXTRA_EXPECTED_REVISIONS
}

/**
 * Lifecycle 的原子改名（P1-23；11 §7.6、20 §3、§7，24 §1「通用的原子改名」，D57、D230、D234、D250、D257、D286、D287）：對照和改寫的規則在
 * `lifecycle-rename.ts`，這裡負責讀檔、revision 和交易，和批次寫入用同一套（`Batch`）：
 * - 先用 `renameConfig` 改 Lifecycle 的模型和外殼；失敗時整批拒絕（`semantic.invalid_batch`，診斷在 `/renames/<i>/…`），什麼都不寫。
 * - 再找出這個變更集裡所有引用這份 Lifecycle 的 Feature、Contract、Scenario，改寫錨點、決策表條件、`eventPath`。全部（Lifecycle 和
 *   每個改到的資源）變成儲存引擎的一次批次寫入，走交易日誌（20 §7：跨資源寫入例如原子改名），崩潰之後復原成改名之前或之後，
 *   不會留下一半的引用。
 * - **revision**：Lifecycle 是呼叫端要改的資源，要帶讀到的 revision（`expectedRevisions`，和批次寫入相同）。引用它的資源是照目前的
 *   內容機械地改寫，呼叫端不需要讀過，所以不要求 revision；交易裡讀到的 revision 照樣交給儲存引擎比對，中途被改過就整批拒絕。
 *   呼叫端也可以帶其他資源的 revision 當前提。
 * - **衝突中的資源**（D286）：Lifecycle 本身衝突中〔推得：D286〕，或任何一個衝突中的資源在目標版本或這個變更集的版本引用這份
 *   Lifecycle、或讀不出來〔推得：D286〕，整批拒絕（`semantic.rename_conflicted`），要人先解決衝突。不照 D230 用目標版本的 revision
 *   改寫：那樣會把衝突標成已解決、丟掉這個變更集自己的修改，改名不該代替人決定衝突怎麼解。
 * - **已軟刪除的引用方一起改寫**（D286）：已軟刪除的 Rule、Clause（包括所在的 Feature、Contract 已軟刪除）和 Scenario 在
 *   同一個交易裡改名、保持刪除標記，復原之後仍然有效。這是 D252「刪除時內容不變」的例外（D286）：改名是不改變
 *   意思的機械重構，作者的編輯照樣要先復原（D58）（`nodes.ts` 的 `rewriteDeleted`、儲存引擎的 `keepDeleted`）。回應的 `references`
 *   把它們標成 `deleted`；`skipped` 只列讀不懂的檔案。
 * - **引用方的數量沒有上限**（D286）：改名必須原子，不能拆批；回應的 `referrerFiles` 是改寫到的檔案數。改寫期間這個變更集的
 *   其他讀寫要等（開發機上約每個引用方 19 毫秒）。
 * - **改名紀錄**（D287）：回應帶改名前後的模型 digest；變更集服務把 Lifecycle ID、`renames`、兩個 digest 依序存進變更集的
 *   資料庫紀錄（`change_set_lifecycle_renames`），P1-24 依序套用到舊模型上再比較。
 * - **其他變更集**不在這次交易的範圍：它們之後 merge 或同步時，引用舊名稱的地方照 D110 是「目標不存在」，擋 merge（11 §7.3
 *   「名稱被刪掉時」同樣的處理）。
 * - 已軟刪除的 Lifecycle 不能改名（`semantic.resource_deleted`，先復原）。
 */
export type LifecycleRenameInput = Readonly<{
	lifecycleId: string
	renames: readonly LifecycleRename[]
	expectedRevisions?: Readonly<Record<string, string>>
}>

/** 改寫到的引用方（Rule、Clause 帶所在的資源）；`deleted`：節點本身或所在的資源已軟刪除（D286）。 */
export type LifecycleRenameReference = Readonly<{ kind: 'rule' | 'clause' | 'scenario'; id: string; owner?: Readonly<{ kind: 'feature' | 'contract'; id: string }>; deleted?: true }>

export type LifecycleRenameResult = Readonly<{
	lifecycleId: string
	/** merifold `renameConfig` 的 `changes`：模型裡每一處被改寫的 key 和值，`path` 是資源內容裡的 JSON pointer（`/model/...`）。 */
	changes: LifecycleRenameOutcomeChanges
	/** 這次改寫到的 Rule、Clause、Scenario。 */
	references: readonly LifecycleRenameReference[]
	/** 沒有改寫的檔案：讀不懂的 Feature、Contract、Scenario（不知道有沒有引用，裡面可能留著舊名稱）。 */
	skipped: readonly LifecycleRenameSkipped[]
	/** 這次改寫到的引用方檔案數（Feature、Contract、Scenario，不含 Lifecycle 本身）。 */
	referrerFiles: number
	/** 改名前後的模型 digest（18 §2.1）：改名紀錄（D287）的一部分。 */
	digestBefore: string
	digestAfter: string
	/** 實際寫入的資源和寫入後的 revision。 */
	resources: SemanticBatchResult['resources']
	/** 改名之後的 Lifecycle 的建議性檢查結果（和批次寫入相同，D241）。 */
	diagnostics: readonly SemanticBatchDiagnostic[]
}>

export type LifecycleRenameSkipped = Readonly<{ kind: 'feature' | 'contract' | 'scenario'; id: string; reason: 'unreadable' }>

type LifecycleRenameOutcomeChanges = Extract<ReturnType<typeof renameLifecycle>, { ok: true }>['changes']

/** 套用一次改名；整批成功才寫入。拒絕時丟出 {@link SemanticBatchError}。 */
export async function applyLifecycleRename(engine: FileNativePersistence, input: LifecycleRenameInput, options: SemanticBatchOptions = {}): Promise<LifecycleRenameResult> {
	if (input.renames.length === 0 || input.renames.length > MAX_LIFECYCLE_RENAMES)
		throw invalid(`A rename has 1 to ${MAX_LIFECYCLE_RENAMES} entries.`, [{ code: 'semantic.batch_size', path: '/renames', message: `renames has 1 to ${MAX_LIFECYCLE_RENAMES} entries.` }])
	const revisionKeys = Object.keys(input.expectedRevisions ?? {}).length
	const maxRevisions = maxExpectedRevisions(MAX_SEMANTIC_BATCH_OPERATIONS)
	if (revisionKeys > maxRevisions)
		throw invalid('expectedRevisions names too many resources.', [{ code: 'semantic.too_many_revisions', path: '/expectedRevisions', message: `expectedRevisions has ${revisionKeys} entries; a rename takes at most ${maxRevisions}.` }])
	const batch = new Batch(engine, () => engine.generateId(), new Set(), new Map())
	try {
		const renamed = await batch.rename(input, options.conflicted ?? new Set(), options.conflictedOurs ?? new Map())
		batch.checkLifecycleCount()
		const writes = await batch.plan(input.expectedRevisions ?? {}, options.conflicted ?? new Set())
		const resources = await batch.write(writes)
		return { lifecycleId: input.lifecycleId, ...renamed, resources, diagnostics: batch.lifecycleDiagnostics() }
	}
	catch (error) {
		// 改名只有一個「操作」：批次寫入共用的位置 `/operations/0` 換成請求的 `renames`（訊息裡另外寫了是哪個資源的哪個位置）。
		if (!(error instanceof SemanticBatchError)) throw error
		const remap = (path: string) => path === RENAME_OPERATION ? '/renames' : path.startsWith(`${RENAME_OPERATION}/`) ? `/renames${path.slice(RENAME_OPERATION.length)}` : path
		throw new SemanticBatchError(error.code, error.message, error.diagnostics.map(item => ({ ...item, path: remap(item.path) })))
	}
}

const RENAME_OPERATION = '/operations/0'

/** 一批裡寫關係目標的位置總數（{@link MAX_SEMANTIC_BATCH_TARGETS}）。 */
function countTargets(operations: readonly SemanticOperation[]): number {
	const length = (value: unknown) => Array.isArray(value) ? value.length : 0
	let total = 0
	for (const operation of operations) {
		if (operation.op === 'relate') total += length(operation.add) + length(operation.remove)
		if (operation.op === 'move') total += length(operation.constrains)
		if (operation.op !== 'create' && operation.op !== 'update') continue
		for (const key of RELATION_KEYS) total += length(operation.data[key])
		total += length(operation.data[SCENARIO_FIXTURES_FIELD])
		total += length(operation.data[DERIVED_FROM_FIELD])
		// statement 裡不同的 `{{ref:…}}`（P1-05，`text-refs.ts`）。
		const refs = (value: unknown) => typeof value === 'string' ? textRefCount(value) : 0
		total += refs(operation.data.statement)
		for (const key of EMBEDDED_KEYS) {
			const list = operation.data[key]
			for (const item of Array.isArray(list) ? list : []) if (isRecord(item)) total += length(item.constrains) + refs(item.statement)
		}
	}
	return total
}

// ---- 暫時代號 ----

type Resolved = Readonly<{
	operations: readonly SemanticOperation[]
	aliases: ReadonlyMap<string, string>
	/** 操作的 `alias` 配發的 ID（以操作的位置為 key）。 */
	assigned: ReadonlyMap<number, string>
	/** 所有預先配發給內嵌節點的 ID（交給 `nodes.ts` 當作工具配發的 ID）。 */
	carried: ReadonlySet<string>
}>

const RELATION_KEYS = ['motivates', 'demonstrates', 'constrains'] as const
const EMBEDDED_KEYS = ['rules', 'clauses'] as const

/** 先替每個代號配發 ID，再把所有寫 ID 的位置換成 ID（24 §1：交易裡先配發 ID、再換掉代號）。 */
function resolveAliases(operations: readonly SemanticOperation[], generateId: () => string): Resolved {
	const issues: Diagnostic[] = []
	const aliases = new Map<string, string>()
	const assigned = new Map<number, string>()
	const carried = new Set<string>()
	const define = (alias: unknown, path: string): string | undefined => {
		if (typeof alias !== 'string' || !SEMANTIC_ALIAS_PATTERN.test(alias)) {
			issues.push({ code: 'semantic.invalid_alias', path, message: 'An alias is tmp: followed by 1–64 letters, digits, ".", "_" or "-", starting with a letter or digit (24 §1).' })
			return undefined
		}
		if (aliases.has(alias)) {
			issues.push({ code: 'semantic.alias_duplicate', path, message: `${alias} is defined more than once in this batch (D250).` })
			return undefined
		}
		const id = generateId()
		aliases.set(alias, id)
		return id
	}
	// 第一輪：定義。
	for (const [index, operation] of operations.entries()) {
		const at = `/operations/${index}`
		if (operation.op === 'create' && operation.alias !== undefined) {
			const id = define(operation.alias, `${at}/alias`)
			if (id !== undefined) {
				assigned.set(index, id)
				if (operation.kind === 'rule' || operation.kind === 'clause') carried.add(id)
			}
		}
		if (operation.op === 'create' || operation.op === 'update') {
			for (const key of EMBEDDED_KEYS) {
				const list = operation.data[key]
				if (!Array.isArray(list)) continue
				for (const [position, item] of list.entries()) {
					if (!isRecord(item) || !Object.hasOwn(item, 'alias')) continue
					const path = `${at}/data/${key}/${position}/alias`
					if (item.id !== undefined) {
						issues.push({ code: 'semantic.invalid_alias', path, message: 'An alias names a new node; a node that keeps its id has no alias.' })
						continue
					}
					const id = define(item.alias, path)
					if (id !== undefined) carried.add(id)
				}
			}
		}
	}
	// 第二輪：換掉代號。
	const ref = (value: unknown, path: string, undefinedMessage?: string): unknown => {
		if (typeof value !== 'string' || !value.startsWith(ALIAS_PREFIX)) return value
		const id = aliases.get(value)
		if (id === undefined) issues.push({ code: 'semantic.alias_undefined', path, message: undefinedMessage ?? `${value} is not defined in this batch; define it with alias on a create operation (D250).` })
		return id ?? value
	}
	const refs = (value: unknown, path: string, undefinedMessage?: (alias: unknown) => string): unknown => Array.isArray(value) ? value.map((item, index) => ref(item, `${path}/${index}`, undefinedMessage?.(item))) : value
	// Rule、Clause 的 statement 裡的 `{{ref:tmp:…}}`（P1-05，24 §1 列出的寫內部 ID 的位置之一，`text-refs.ts`）。
	// 沒有定義的代號照 `ref` 記下錯誤、整批拒絕；同一段 statement 裡重複的同一個代號只報一次。
	const statement = (value: unknown, path: string): unknown => {
		if (typeof value !== 'string') return value
		const reported = new Set<string>()
		return replaceTextRefAliases(value, (alias) => {
			if (!reported.has(alias)) ref(alias, path)
			reported.add(alias)
			return aliases.get(alias)
		})
	}
	// 決策表條件引用 Lifecycle 的 `lifecycleId`（P1-20、11 §8；24 §1 列出的寫內部 ID 的位置之一）。
	const table = (value: unknown, path: string): unknown => {
		if (!isRecord(value) || !Array.isArray(value.conditions)) return value
		return { ...value, conditions: value.conditions.map((condition, index) => isRecord(condition) && Object.hasOwn(condition, 'lifecycleId') ? { ...condition, lifecycleId: ref(condition.lifecycleId, `${path}/conditions/${index}/lifecycleId`) } : condition) }
	}
	// Rule、Clause 的 `anchors[].lifecycleId`（P1-18、11 §7.3；24 §1 列出的寫內部 ID 的位置之一）。
	const anchors = (value: unknown, path: string): unknown => Array.isArray(value)
		? value.map((anchor, index) => isRecord(anchor) && Object.hasOwn(anchor, 'lifecycleId') ? { ...anchor, lifecycleId: ref(anchor.lifecycleId, `${path}/${index}/lifecycleId`) } : anchor)
		: value
	const data = (value: Data, path: string): Data => {
		const copy: Record<string, unknown> = { ...value }
		for (const key of RELATION_KEYS) {
			if (Object.hasOwn(copy, key)) copy[key] = refs(copy[key], `${path}/${key}`)
		}
		// Scenario 引用的範例資料（P1-08，D91；結構性引用）。範例資料不在這個工具建立（24 §1〔推得：D250〕：先用自己的工具建立、
		// 再用 ID 引用），代號只會換成這一批的語意節點，種類不對由 validate 報；沒有定義的代號說明要先用 create_fixture。
		if (Object.hasOwn(copy, SCENARIO_FIXTURES_FIELD)) copy[SCENARIO_FIXTURES_FIELD] = refs(copy[SCENARIO_FIXTURES_FIELD], `${path}/${SCENARIO_FIXTURES_FIELD}`, alias => `${String(alias)} is not defined in this batch. Example data is not created by this tool: create it first with create_fixture and put its ID in fixtures (24 §1).`)
		// 語意節點的來源主題（P1-09，D63）。主題不在這個工具建立（和範例資料一樣有自己的工具，24 §1），代號只會換成這一批的語意節點，
		// 種類不對在寫入時拒絕；沒有定義的代號說明要先用 create_topic。
		if (Object.hasOwn(copy, DERIVED_FROM_FIELD)) copy[DERIVED_FROM_FIELD] = refs(copy[DERIVED_FROM_FIELD], `${path}/${DERIVED_FROM_FIELD}`, alias => `${String(alias)} is not defined in this batch. Topics are not created by this tool: create the topic first with create_topic and put its ID in derivedFrom (24 §1).`)
		// 新的 Rule、Clause（`create` 的 kind rule、clause）和單一 Rule、Clause 的 `update` 直接寫 `decisionTable`。
		if (Object.hasOwn(copy, 'decisionTable')) copy.decisionTable = table(copy.decisionTable, `${path}/decisionTable`)
		if (Object.hasOwn(copy, 'statement')) copy.statement = statement(copy.statement, `${path}/statement`)
		if (Object.hasOwn(copy, 'anchors')) copy.anchors = anchors(copy.anchors, `${path}/anchors`)
		// Scenario 的 `eventPath.lifecycleId`（P1-21、11 §7.5；24 §1 列出的寫內部 ID 的位置之一）。
		if (isRecord(copy.eventPath) && Object.hasOwn(copy.eventPath, 'lifecycleId')) copy.eventPath = { ...copy.eventPath, lifecycleId: ref(copy.eventPath.lifecycleId, `${path}/eventPath/lifecycleId`) }
		for (const key of EMBEDDED_KEYS) {
			const list = copy[key]
			if (!Array.isArray(list)) continue
			copy[key] = list.map((item, position) => {
				if (!isRecord(item)) return item
				const node: Record<string, unknown> = { ...item }
				const at = `${path}/${key}/${position}`
				if (Object.hasOwn(node, 'alias')) {
					// 新的節點帶著預先配發的 ID 交給 `nodes.ts`（`carriedIds`）；定義有問題的代號在第一輪已經記下，整批會拒絕。
					const id = typeof node.alias === 'string' ? aliases.get(node.alias) : undefined
					delete node.alias
					if (id !== undefined && node.id === undefined) node.id = id
				}
				else if (Object.hasOwn(node, 'id')) node.id = ref(node.id, `${at}/id`)
				if (Object.hasOwn(node, 'constrains')) node.constrains = refs(node.constrains, `${at}/constrains`)
				if (Object.hasOwn(node, 'decisionTable')) node.decisionTable = table(node.decisionTable, `${at}/decisionTable`)
				if (Object.hasOwn(node, 'statement')) node.statement = statement(node.statement, `${at}/statement`)
				if (Object.hasOwn(node, 'anchors')) node.anchors = anchors(node.anchors, `${at}/anchors`)
				return node
			})
		}
		return copy
	}
	const owner = (operation: Readonly<{ owner?: string }>, at: string) => operation.owner !== undefined ? { owner: ref(operation.owner, `${at}/owner`) as string } : {}
	const result = operations.map((operation, index): SemanticOperation => {
		const at = `/operations/${index}`
		switch (operation.op) {
			case 'create':
				return { ...operation, ...(operation.owner !== undefined ? { owner: ref(operation.owner, `${at}/owner`) as string } : {}), data: data(operation.data, `${at}/data`) }
			case 'update':
				return { ...operation, ...owner(operation, at), id: ref(operation.id, `${at}/id`) as string, data: data(operation.data, `${at}/data`) }
			case 'delete':
			case 'restore':
				return { ...operation, ...owner(operation, at), id: ref(operation.id, `${at}/id`) as string }
			case 'move':
				return { ...operation, ...owner(operation, at), id: ref(operation.id, `${at}/id`) as string, to: ref(operation.to, `${at}/to`) as string, ...(operation.constrains ? { constrains: refs(operation.constrains, `${at}/constrains`) as string[] } : {}) }
			case 'relate':
				return {
					...operation,
					...owner(operation, at),
					id: ref(operation.id, `${at}/id`) as string,
					...(operation.add ? { add: refs(operation.add, `${at}/add`) as string[] } : {}),
					...(operation.remove ? { remove: refs(operation.remove, `${at}/remove`) as string[] } : {}),
				}
		}
	})
	if (issues.length > 0) throw invalid('The batch uses temporary aliases incorrectly; nothing was written.', issues)
	return { operations: result, aliases, assigned, carried }
}

// ---- 套用 ----

type Working = {
	readonly kind: SemanticStoredKind
	readonly id: string
	/** 寫入前的版本；這一批新建的資源沒有。 */
	readonly base?: StoredResource
	data: JsonObject
	deleted: boolean
	/** 這一批對它的軟刪除或復原（不能和其他修改放在同一批，見 {@link Batch.lifecycle}）。 */
	lifecycle?: 'delete' | 'restore'
	/** 改到它的操作位置。 */
	readonly touched: number[]
	/** 最後一個整份內容的操作（建立、整份改寫）之後沒有其他操作時，儲存引擎的診斷可以照它換回請求的位置。 */
	lastFull?: Readonly<{ index: number; mapPath: (path: string) => string }>
}

type EmbeddedHit = Readonly<{ owner: Working; kind: EmbeddedNodeKind; node: Readonly<Record<string, unknown>> }>
/** `others`：同一個 ID 在其他檔案裡的另外幾份（D255）。 */
type Target = Readonly<{ type: 'resource'; working: Working }> | (Readonly<{ type: 'embedded'; others: readonly EmbeddedHit[] }> & EmbeddedHit)

class Batch {
	private readonly resources = new Map<string, Working>()
	private disk: Map<string, StoredResource & Readonly<{ kind: SemanticResourceKind }>> | undefined
	private embeddedOwners: Map<string, string[]> | undefined
	/**
	 * 改名機械地改寫的引用方（P1-23）：不要求呼叫端帶 revision（衝突中的資源改名前就整批拒絕，D286）；已軟刪除的只有在這裡面才用
	 * 儲存引擎的 `keepDeleted` 寫入（D286，見 {@link applyLifecycleRename}）。
	 */
	private readonly implicit = new Set<string>()

	/** `aliasOf`：暫時代號配發的 ID → 代號，讓「在建立之前就操作」得到明確的錯誤。 */
	constructor(private readonly engine: FileNativePersistence, private readonly generateId: () => string, private readonly carried: ReadonlySet<string>, private readonly aliasOf: ReadonlyMap<string, string>) {}

	async apply(index: number, operation: SemanticOperation, aliasId: string | undefined): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		switch (operation.op) {
			case 'create': {
				if (operation.kind === 'rule' || operation.kind === 'clause') return this.createEmbedded(index, operation, aliasId)
				if (operation.owner !== undefined) throw invalid('owner is only for a new Rule or Clause.', [{ code: 'semantic.invalid_value', path: `${at}/owner`, message: `A new ${operation.kind} has no owner; owner names the Feature or Contract of a new Rule or Clause.` }])
				const id = aliasId ?? this.generateId()
				const prepared = this.prepare(index, operation.kind, operation.data, undefined, { ownId: id }, path => `${at}/data${path}`)
				const working: Working = { kind: operation.kind, id, data: prepared.data, deleted: false, touched: [index], lastFull: { index, mapPath: prepared.mapPath } }
				this.resources.set(id, working)
				return { index, op: 'create', kind: operation.kind, id }
			}
			case 'update': {
				const target = await this.resolve(operation.id, `${at}/id`, operation.owner)
				if (target.type === 'resource') {
					const working = this.editable(target.working, index)
					const prepared = this.prepare(index, working.kind, operation.data, working, {}, path => `${at}/data${path}`)
					this.commit(working, index, prepared.data, { index, mapPath: prepared.mapPath })
					return { index, op: 'update', kind: working.kind, id: working.id }
				}
				const owner = this.editable(target.owner, index)
				this.liveNode(target, index)
				for (const key of ['id', 'deleted', 'alias']) {
					if (Object.hasOwn(operation.data, key)) throw invalid(`${key} cannot be written in an update of a ${target.kind}.`, [{ code: 'semantic.invalid_value', path: `${at}/data/${key}`, message: key === 'deleted' ? `Delete a ${target.kind} with op: delete (D252).` : `The ${target.kind} keeps its ID; write only its content.` }])
				}
				const nodes = liveNodes(owner).map(node => node.id === operation.id ? { ...operation.data, id: operation.id } : node)
				this.editEmbedded(index, owner, nodes, operation.id, {})
				return { index, op: 'update', kind: target.kind, id: operation.id, owner: { kind: owner.kind, id: owner.id } }
			}
			case 'delete':
			case 'restore': {
				const target = await this.resolve(operation.id, `${at}/id`, operation.owner)
				if (target.type === 'resource') {
					this.lifecycle(target.working, index, operation.op)
					return { index, op: operation.op, kind: target.working.kind, id: target.working.id }
				}
				const owner = this.editable(target.owner, index)
				// D255：同一個 ID 在別的檔案還有沒刪除的一份時，從這個檔案直接拿掉這一份，不留刪除標記（ID 沒有消失，不違反 D252）。
				// 「沒刪除」指那一份沒有刪除標記，所在的 Feature、Contract 也沒有軟刪除（11 §2〔推得：D58、D255〕）。
				if (operation.op === 'delete' && target.others.some(other => other.node.deleted !== true && !other.owner.deleted)) {
					this.editEmbedded(index, owner, liveNodes(owner).filter(node => node.id !== operation.id), undefined, { movedOut: new Set([operation.id]) })
					return { index, op: 'delete', kind: target.kind, id: operation.id, owner: { kind: owner.kind, id: owner.id }, removedDuplicate: true }
				}
				const deleted = target.node.deleted === true
				if (operation.op === 'delete' && deleted) throw new SemanticBatchError('semantic.resource_deleted', `The ${target.kind} is already deleted.`, [{ code: 'semantic.node_deleted', path: `${at}/id`, message: `The ${target.kind} ${operation.id} is already deleted (D252).` }])
				if (operation.op === 'restore' && !deleted) throw invalid(`The ${target.kind} is not deleted.`, [{ code: 'semantic.node_not_deleted', path: `${at}/id`, message: `The ${target.kind} ${operation.id} is not deleted.` }])
				const nodes = operation.op === 'delete'
					? liveNodes(owner).map(node => node.id === operation.id ? { id: operation.id, deleted: true } : node)
					: [...liveNodes(owner), withoutDeleted(target.node)]
				this.editEmbedded(index, owner, nodes, operation.id, {})
				return { index, op: operation.op, kind: target.kind, id: operation.id, owner: { kind: owner.kind, id: owner.id } }
			}
			case 'move':
				return this.move(index, operation)
			case 'relate':
				return this.relate(index, operation)
		}
	}

	/**
	 * 改名（P1-23，{@link applyLifecycleRename}）：改 Lifecycle，再改寫每個引用方；寫入在 `plan`、`write`。已軟刪除的引用方一起改寫
	 * （D286）。衝突中的資源（D286）：Lifecycle 本身衝突中，或任何一個衝突中的資源在任一邊的版本引用這份 Lifecycle、或讀不出來，
	 * 整批拒絕。`conflictedOurs` 是衝突中的資源在這個變更集那一邊的版本有沒有引用這份 Lifecycle（變更集服務從 Git 讀）。
	 */
	async rename(input: LifecycleRenameInput, conflicted: ReadonlySet<string>, conflictedOurs: ReadonlyMap<string, ConflictedOursReference>): Promise<Pick<LifecycleRenameResult, 'changes' | 'references' | 'skipped' | 'referrerFiles' | 'digestBefore' | 'digestAfter'>> {
		const target = await this.resolve(input.lifecycleId, '/target/id')
		if (target.type !== 'resource' || target.working.kind !== LIFECYCLE_RESOURCE_KIND)
			throw invalid('Only Lifecycle names are renamed here.', [{ code: 'semantic.invalid_target', path: '/target/id', message: `${input.lifecycleId} is ${target.type === 'resource' ? `a ${target.working.kind}` : `a ${target.kind}`}; the contract names renamed here are a Lifecycle's members, states and events (20 §3).` }])
		const lifecycle = target.working
		if (lifecycle.deleted)
			throw new SemanticBatchError('semantic.resource_deleted', 'The Lifecycle is deleted.', [{ code: 'semantic.resource_deleted', path: '/target/id', message: `The Lifecycle ${lifecycle.id} is deleted; restore it first (write_semantic_nodes, op: restore).` }])
		const digestBefore = lifecycleDigest(lifecycle.data.model)
		const outcome = renameLifecycle(lifecycle.data, input.renames)
		if (!outcome.ok) throw invalid('The Lifecycle rename refused the renames; nothing was written (11 §7.6).', outcome.diagnostics)
		const { found, unreadable } = await this.referrers(lifecycle.id)
		this.refuseConflicted(lifecycle, found, unreadable, conflicted, conflictedOurs)
		this.commit(lifecycle, 0, this.prepare(0, LIFECYCLE_RESOURCE_KIND, outcome.data, lifecycle, {}, () => RENAME_OPERATION).data, undefined)
		const digests = { digestBefore, digestAfter: lifecycleDigest(lifecycle.data.model) }
		const references: LifecycleRenameReference[] = []
		// 讀不懂的檔案不知道有沒有引用這份 Lifecycle，照樣列出：裡面可能留著舊名稱（validate 另外回報檔案本身的問題）。
		const skipped: LifecycleRenameSkipped[] = unreadable.map(file => ({ ...file, reason: 'unreadable' as const }))
		if (!outcome.map.changed) return { changes: outcome.changes, references, skipped, referrerFiles: 0, ...digests }
		for (const working of found) {
			if (working.kind === 'scenario') {
				const next = renameScenarioReferences(working.data, lifecycle.id, outcome.map)
				if (!next) continue
				const deleted = working.deleted ? [{ kind: 'scenario', id: working.id }] : []
				this.withDeletedContext(deleted, () => this.commit(working, 0, this.prepare(0, 'scenario', next, working, {}, () => RENAME_OPERATION).data, undefined))
				this.implicit.add(working.id)
				references.push({ kind: 'scenario', id: working.id, ...(working.deleted ? { deleted: true as const } : {}) })
				continue
			}
			const owner = { kind: working.kind as 'feature' | 'contract', id: working.id }
			const kind = working.kind === 'feature' ? 'rule' : 'clause'
			const live: Readonly<Record<string, unknown>>[] = []
			const deleted: Readonly<Record<string, unknown>>[] = []
			let liveChanged = false
			for (const node of nodesOf(working)) {
				const next = renameNodeReferences(node, lifecycle.id, outcome.map)
				if (next) references.push({ kind, id: String(node.id), owner, ...(working.deleted || node.deleted === true ? { deleted: true as const } : {}) })
				// 已刪除的節點只有要改寫時才寫出來（帶刪除標記的完整內容）；其他的照原樣保留（`nodes.ts`）。
				if (node.deleted === true) {
					if (next) deleted.push(next)
				}
				else {
					live.push(next ?? node)
					if (next) liveChanged = true
				}
			}
			if (!liveChanged && deleted.length === 0) continue
			// 沒刪除的節點和已刪除的節點分兩步寫：已刪除的節點違反寫入規則時，診斷能說清楚是已刪除的節點（L3）。所在的資源已軟刪除時，
			// 每個節點都算已刪除。
			const liveContext = working.deleted ? live.filter((node, index) => node !== nodesOf(working).filter(item => item.deleted !== true)[index]).map(node => ({ kind, id: String(node.id) })) : []
			if (liveChanged) this.withDeletedContext(liveContext, () => this.editEmbedded(0, working, live, undefined, {}))
			if (deleted.length > 0) this.withDeletedContext(deleted.map(node => ({ kind, id: String(node.id) })), () => this.editEmbedded(0, working, [...liveNodes(working), ...deleted], undefined, { rewriteDeleted: new Set(deleted.map(node => String(node.id))) }))
			this.implicit.add(working.id)
		}
		return { changes: outcome.changes, references, skipped, referrerFiles: this.implicit.size, ...digests }
	}

	/**
	 * 改寫已軟刪除的節點時的寫入錯誤補上說明（D286）：違反寫入規則的可能是已刪除的節點，作者看不到它，要先復原、修正、再刪除。
	 */
	private withDeletedContext(nodes: readonly Readonly<{ kind: string; id: string }>[], write: () => void): void {
		try {
			write()
		}
		catch (error) {
			if (!(error instanceof SemanticBatchError) || nodes.length === 0) throw error
			const which = nodes.map(node => `${node.kind} ${node.id}`).join(', ')
			throw new SemanticBatchError(error.code, error.message, error.diagnostics.map(item => ({ ...item, message: `${item.message} The rename also rewrites deleted nodes (${which}, D286), and this write rule applies to them too; restore the deleted node, fix it, delete it again, then rename.` })))
		}
	}

	/**
	 * D286：改名不代替人決定衝突怎麼解（衝突中的資源在 worktree 裡是目標分支的版本，改寫它會把衝突標成已解決、丟掉這個變更集自己的
	 * 修改）。Lifecycle 本身衝突中、任何一個衝突中的資源在目標版本或這個變更集的版本引用這份 Lifecycle、或讀不出來時，整批拒絕
	 * 〔推得：D286〕：只看要改寫的資源不夠，我方版本引用、目標版本沒有引用的資源，解決衝突之後會留下舊名稱。
	 */
	private refuseConflicted(lifecycle: Working, found: readonly Working[], unreadable: readonly Readonly<{ kind: string; id: string }>[], conflicted: ReadonlySet<string>, conflictedOurs: ReadonlyMap<string, ConflictedOursReference>): void {
		// 以資源 ID 為 key：同一個資源兩邊的原因合成一筆診斷。
		const reasons = new Map<string, { kind: string; why: string[] }>()
		const add = (id: string, kind: string | undefined, reason: string) => {
			const entry = reasons.get(id) ?? { kind: kind ?? 'resource', why: [] }
			if (kind !== undefined) entry.kind = kind
			entry.why.push(reason)
			reasons.set(id, entry)
		}
		if (conflicted.has(lifecycle.id)) add(lifecycle.id, 'lifecycle', 'is the Lifecycle being renamed')
		for (const working of found) {
			if (conflicted.has(working.id) && referencesLifecycle(working.data, lifecycle.id)) add(working.id, working.kind, 'references the Lifecycle in the target branch\'s version')
		}
		for (const file of unreadable) {
			if (conflicted.has(file.id)) add(file.id, file.kind, 'cannot be read in the target branch\'s version')
		}
		for (const [id, state] of conflictedOurs) {
			if (state === 'references') add(id, undefined, 'references the Lifecycle in this change set\'s version')
			else if (state === 'unreadable') add(id, undefined, 'cannot be read in this change set\'s version')
		}
		if (reasons.size === 0) return
		throw new SemanticBatchError('semantic.rename_conflicted', 'The rename touches resources that conflict with the target branch; resolve those conflicts first. Nothing was written.', [...reasons].map(([id, { kind, why }]) => ({
			code: 'semantic.rename_conflicted',
			path: id === lifecycle.id ? '/target/id' : RENAME_OPERATION,
			message: `The ${kind} ${id} conflicts with the target branch and ${why.join(' and ')}. A rename never resolves a conflict: resolve it first (accept the target version, or write your version on top of it with the target revision, D230), then rename (D286).`,
		})))
	}

	/**
	 * 可能引用這份 Lifecycle 的 Feature、Contract、Scenario（包括已軟刪除的）：內容裡出現這個 ID 的都算，實際有沒有引用由
	 * `lifecycle-rename.ts` 的改寫判斷。讀不懂的檔案略過（和 {@link diskResources} 一樣）；它們的引用照 D110 由 validate 回報。
	 */
	private async referrers(lifecycleId: string): Promise<Readonly<{ found: readonly Working[]; unreadable: readonly Readonly<{ kind: 'feature' | 'contract' | 'scenario'; id: string }>[] }>> {
		const found: Working[] = []
		const unreadable: { kind: 'feature' | 'contract' | 'scenario'; id: string }[] = []
		await this.engine.withReadLock(async () => {
			for (const kind of ['feature', 'contract', 'scenario'] as const) {
				const collection = this.engine.collection(kind)
				for (const id of await collection.idsUnlocked()) {
					const existing = this.resources.get(id)
					if (existing) {
						if (canonicalJsonStringify(existing.data).includes(lifecycleId)) found.push(existing)
						continue
					}
					let stored: StoredResource | undefined
					try { stored = await collection.readUnlocked(id) }
					catch (error) {
						if (!(error instanceof PersistenceError)) throw error
						unreadable.push({ kind, id })
						continue
					}
					if (!stored || !canonicalJsonStringify(stored.data).includes(lifecycleId)) continue
					const working: Working = { kind, id, base: stored, data: stored.data, deleted: stored.deleted, touched: [] }
					this.resources.set(id, working)
					found.push(working)
				}
			}
		})
		return { found, unreadable }
	}

	private async createEmbedded(index: number, operation: Extract<SemanticOperation, { op: 'create' }>, aliasId: string | undefined): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		if (operation.owner === undefined) throw invalid('A new Rule or Clause needs an owner.', [{ code: 'semantic.required', path: `${at}/owner`, message: `owner names the ${operation.kind === 'rule' ? 'Feature' : 'Contract'} the new ${operation.kind} goes into.` }])
		const owner = this.editable(await this.ownerOf(operation.owner, operation.kind === 'rule' ? 'feature' : 'contract', `${at}/owner`), index)
		for (const key of ['id', 'deleted', 'alias']) {
			if (Object.hasOwn(operation.data, key)) throw invalid(`${key} cannot be written in a new ${operation.kind}.`, [{ code: key === 'id' ? 'semantic.id_assigned_by_caller' : 'semantic.invalid_value', path: `${at}/data/${key}`, message: key === 'id' ? 'The tool assigns the ID (D134); name the new node with the operation\'s alias instead.' : `A new ${operation.kind} is live and is named by the operation's alias.` }])
		}
		const id = aliasId ?? this.generateId()
		this.editEmbedded(index, owner, [...liveNodes(owner), { ...operation.data, id }], id, { carriedIds: new Set([id]) })
		return { index, op: 'create', kind: operation.kind, id, owner: { kind: owner.kind, id: owner.id } }
	}

	private async move(index: number, operation: Extract<SemanticOperation, { op: 'move' }>): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		const found = await this.resolve(operation.id, `${at}/id`, operation.owner)
		if (found.type !== 'embedded') throw invalid('Only Rules and Clauses move.', [{ code: 'semantic.invalid_move', path: `${at}/id`, message: `${operation.id} is a ${found.working.kind}; move takes a Rule or a Clause (11 §2).` }])
		this.liveNode(found, index)
		const source = this.editable(found.owner, index)
		const target = await this.resolve(operation.to, `${at}/to`)
		if (target.type !== 'resource' || (target.working.kind !== 'feature' && target.working.kind !== 'contract'))
			throw invalid('A Rule or Clause moves into a Feature or a Contract.', [{ code: 'semantic.invalid_owner', path: `${at}/to`, message: `to names a Feature (the node becomes a Rule) or a Contract (it becomes a Clause); ${operation.to} is ${target.type === 'resource' ? `a ${target.working.kind}` : `a ${target.kind}`}.` }])
		const destination = this.editable(target.working, index)
		const becomes: EmbeddedNodeKind = destination.kind === 'feature' ? 'rule' : 'clause'
		const toClause = found.kind === 'rule' && becomes === 'clause'
		const toRule = found.kind === 'clause' && becomes === 'rule'
		if (operation.constrains !== undefined && !toClause)
			throw invalid('constrains is only for a Rule that becomes a Clause.', [{ code: 'semantic.invalid_value', path: `${at}/constrains`, message: 'constrains sets the scope of a Rule moved into a Contract (it becomes a Clause); edit an existing Clause\'s constrains with relate or update.' }])
		if (operation.dropConstrains !== undefined && !toRule)
			throw invalid('dropConstrains is only for a Clause that becomes a Rule.', [{ code: 'semantic.invalid_value', path: `${at}/dropConstrains`, message: 'dropConstrains confirms that a Clause moved into a Feature loses its own constrains.' }])
		const node = found.node
		if (toClause && Object.hasOwn(node, 'uiNotNeeded'))
			throw invalid('A Rule marked uiNotNeeded cannot become a Clause.', [{ code: 'semantic.conversion_drops_field', path: `${at}/id`, message: `The Rule ${operation.id} is marked uiNotNeeded (D84), which a Clause has no field for. Clear it with an update of the Rule earlier in the batch if it should become a Clause.` }])
		// 領域定義的標示（D280）和 `uiNotNeeded` 一樣只在 Rule 上，照同一個做法先拒絕（RFC 沒有規定互轉時怎麼處理，見回報）。
		if (toClause && Object.hasOwn(node, 'definition'))
			throw invalid('A Rule marked definition cannot become a Clause.', [{ code: 'semantic.conversion_drops_field', path: `${at}/id`, message: `The Rule ${operation.id} is marked definition (D280), which a Clause has no field for. Clear it with an update of the Rule earlier in the batch if it should become a Clause.` }])
		if (toRule && Object.hasOwn(node, 'constrains') && operation.dropConstrains !== true)
			throw invalid('The Clause has its own constrains, which a Rule cannot keep.', [{ code: 'semantic.conversion_drops_relation', path: `${at}/dropConstrains`, message: `The Clause ${operation.id} has its own constrains, and a Rule has none; pass dropConstrains: true to remove them when it becomes a Rule (spec-tool demote).` }])
		const result: SemanticOperationResult = { index, op: 'move', kind: becomes, id: operation.id, owner: { kind: destination.kind, id: destination.id } }
		if (source === destination) return result
		// 兩種節點都有的欄位（statement、notes，以及之後加上的共同欄位）原樣帶過去；只處理單邊才有的欄位：Rule 的 `uiNotNeeded`、
		// `definition` 上面已經拒絕，Clause 的 `constrains` 照 `dropConstrains` 拿掉，轉成的 Clause 照 `constrains` 寫自己的範圍。
		const { constrains: _ownConstrains, ...shared } = node
		void _ownConstrains
		const moved: Record<string, unknown> = toRule ? shared
			: toClause ? { ...node, ...(operation.constrains !== undefined ? { constrains: operation.constrains } : {}) }
				: { ...node }
		// 先從來源拿掉（不留刪除標記），再加到目的地的最後；兩個檔案在同一個交易裡寫入，儲存引擎看到的是整批之後的狀態。
		this.editEmbedded(index, source, liveNodes(source).filter(item => item.id !== operation.id), undefined, { movedOut: new Set([operation.id]) })
		this.editEmbedded(index, destination, [...liveNodes(destination), moved], undefined, { carriedIds: new Set([operation.id]) })
		return result
	}

	private async relate(index: number, operation: Extract<SemanticOperation, { op: 'relate' }>): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		const target = await this.resolve(operation.id, `${at}/id`, operation.owner)
		const kind: SemanticBatchKind = target.type === 'resource' ? target.working.kind : target.kind
		const expected: Readonly<Partial<Record<SemanticBatchKind, SemanticRelation>>> = { story: 'motivates', scenario: 'demonstrates', contract: 'constrains', clause: 'constrains' }
		// `derivedFrom`（P1-09）：四種資源和 Lifecycle 都有（11 §7.3〔推得：D250〕），Rule、Clause 沒有（`schema.ts`）。Lifecycle 只有這一種關係。
		const derivedFrom = operation.relation === DERIVED_FROM_FIELD && (kind === LIFECYCLE_RESOURCE_KIND || (SEMANTIC_RESOURCE_KINDS as readonly string[]).includes(kind))
		if (!derivedFrom && expected[kind] !== operation.relation)
			throw invalid(`A ${kind} has no ${operation.relation}.`, [{ code: 'semantic.invalid_relation', path: `${at}/relation`, message: expected[kind] ? `A ${kind} has ${expected[kind]}${kind === 'clause' ? '' : ' and derivedFrom'}, not ${operation.relation} (11 §2).` : kind === LIFECYCLE_RESOURCE_KIND ? `A lifecycle has only derivedFrom, not ${operation.relation} (11 §7.3).` : kind === 'feature' ? `A feature has only derivedFrom, not ${operation.relation} (11 §2).` : `A ${kind} has no relations of its own (11 §2).` }])
		if ((operation.add ?? []).length === 0 && (operation.remove ?? []).length === 0)
			throw invalid('relate needs add or remove.', [{ code: 'semantic.required', path: at, message: 'Name the targets to add or remove.' }])
		if (target.type === 'resource') this.editable(target.working, index)
		else {
			this.editable(target.owner, index)
			this.liveNode(target, index)
		}
		const holder = target.type === 'resource' ? target.working.data as Readonly<Record<string, unknown>> : target.node
		const current = Array.isArray(holder[operation.relation]) ? holder[operation.relation] as string[] : []
		const present = new Set(current)
		const issues: Diagnostic[] = []
		const removed = new Set<string>()
		for (const [position, item] of (operation.remove ?? []).entries()) {
			if (!present.has(item) || removed.has(item)) issues.push({ code: 'semantic.relation_not_found', path: `${at}/remove/${position}`, message: `${operation.relation} does not name ${item}.` })
			removed.add(item)
		}
		const kept = current.filter(item => !removed.has(item))
		const keptSet = new Set(kept)
		const added: string[] = []
		const addedSet = new Set<string>()
		for (const [position, item] of (operation.add ?? []).entries()) {
			if (keptSet.has(item) || addedSet.has(item)) issues.push({ code: 'semantic.duplicate_relation', path: `${at}/add/${position}`, message: `${operation.relation} already names ${item} (D250).` })
			else {
				added.push(item)
				addedSet.add(item)
			}
		}
		if (issues.length > 0) throw invalid('The relation edit does not match the current relations.', issues)
		const next = [...kept, ...added]
		if (target.type === 'resource') {
			const working = target.working
			const input: Record<string, unknown> = { ...liveInput(working), [operation.relation]: next }
			// 選填的 `derivedFrom` 拿掉最後一個目標時整個欄位拿掉（有寫就至少一個，`schema.ts`）。
			if (derivedFrom && next.length === 0) delete input[operation.relation]
			const prepared = this.prepare(index, working.kind, input, working, {}, () => at)
			this.commit(working, index, prepared.data, undefined)
			return { index, op: 'relate', kind, id: working.id }
		}
		const owner = target.owner
		this.editEmbedded(index, owner, liveNodes(owner).map(node => node.id === operation.id ? { ...node, constrains: next } : node), undefined, {})
		return { index, op: 'relate', kind, id: operation.id, owner: { kind: owner.kind, id: owner.id } }
	}

	/** 比對 `expectedRevisions`，算出要交給儲存引擎的操作。 */
	async plan(expected: Readonly<Record<string, string>>, conflicted: ReadonlySet<string>): Promise<readonly Readonly<{ working: Working; operation: BatchOperation }>[]> {
		const issues: Diagnostic[] = []
		const writes: { working: Working; operation: BatchOperation }[] = []
		const checked = new Set<string>()
		for (const working of this.resources.values()) {
			const base = working.base
			if (!base) {
				writes.push({ working, operation: { action: 'create', kind: working.kind, id: working.id, data: working.data } })
				continue
			}
			const changed = working.lifecycle !== undefined || canonicalJsonStringify(working.data) !== canonicalJsonStringify(base.data)
			if (!changed) continue
			checked.add(working.id)
			const isConflicted = conflicted.has(working.id)
			const given = expected[working.id] ?? (this.implicit.has(working.id) && !isConflicted ? base.revision : undefined)
			if (given === undefined) {
				issues.push({ code: isConflicted ? 'semantic.conflict_revision_required' : 'semantic.expected_revision_required', path: '/expectedRevisions', message: isConflicted
					? `The ${working.kind} ${working.id} conflicts with the target branch. Read the target version in the change set (get_semantic_node) and pass its revision in expectedRevisions; the change set's own version is in get_change_set_conflicts (D230, 23 §4).`
					: `The ${working.kind} ${working.id} is changed by this batch; pass the revision you read in expectedRevisions.` })
				continue
			}
			if (given !== base.revision) {
				issues.push({ code: 'semantic.revision_conflict', path: jsonPointer('/expectedRevisions', working.id), message: isConflicted
					? `The ${working.kind} ${working.id} conflicts with the target branch, and this is not the revision of the target version in the change set. Read it again (get_semantic_node) and write on top of it (D230, 23 §4).`
					: `The ${working.kind} ${working.id} changed since it was read; read it again.` })
				continue
			}
			const operation: BatchOperation = working.lifecycle !== undefined
				? { action: working.lifecycle, kind: working.kind, id: working.id, expectedRevision: base.revision }
				: { action: 'update', kind: working.kind, id: working.id, expectedRevision: base.revision, data: working.data, ...(working.deleted && base.deleted && this.implicit.has(working.id) ? { keepDeleted: true as const } : {}) }
			writes.push({ working, operation })
		}
		// 沒有改到的資源也可以帶 revision，當作讀到的內容沒有變的前提。
		for (const [id, revision] of Object.entries(expected)) {
			if (checked.has(id)) continue
			const working = this.resources.get(id)
			if (working && !working.base) {
				issues.push({ code: 'semantic.invalid_value', path: jsonPointer('/expectedRevisions', id), message: `${id} is created by this batch and has no revision yet.` })
				continue
			}
			const current = working?.base ?? (isUuidV7(id) ? (await this.loadResource(id))?.base : undefined)
			if (!current) issues.push({ code: 'semantic.node_not_found', path: jsonPointer('/expectedRevisions', id), message: `${id} is not a Story, Feature, Contract, Scenario or Lifecycle in this change set; expectedRevisions is keyed by resource ID (the owner of a Rule or Clause).` })
			else if (current.revision !== revision) issues.push({ code: 'semantic.revision_conflict', path: jsonPointer('/expectedRevisions', id), message: `${id} changed since it was read; read it again.` })
		}
		if (issues.length > 0) {
			const code = issues.some(item => item.code === 'semantic.node_not_found' || item.code === 'semantic.invalid_value') ? 'semantic.invalid_batch' : 'semantic.revision_conflict'
			throw new SemanticBatchError(code, 'The batch does not match the revisions it was based on; nothing was written.', issues)
		}
		return writes
	}

	/** 交給儲存引擎一次寫入；內容檢查的錯誤換回請求的位置。 */
	async write(writes: readonly Readonly<{ working: Working; operation: BatchOperation }>[]): Promise<SemanticBatchResult['resources']> {
		if (writes.length === 0) return []
		let result: Awaited<ReturnType<FileNativePersistence['writeBatch']>>
		try {
			result = await this.engine.writeBatch(writes.map(write => write.operation))
		}
		catch (error) {
			if (!(error instanceof SemanticValidationError)) throw error
			const working = error.resource && this.resources.get(error.resource.id)
			const last = working?.touched.at(-1)
			const diagnostics = error.diagnostics.map((item) => {
				if (!working || last === undefined) return item
				if (working.lastFull) return { ...item, path: `/operations/${working.lastFull.index}/data${working.lastFull.mapPath(item.path)}` }
				return { ...item, path: `/operations/${last}`, message: `${item.message} (${working.kind} ${working.id} at ${item.path || '/'})` }
			})
			throw new SemanticBatchError('semantic.invalid_node', `${error.message} Nothing was written.`, diagnostics)
		}
		if (!result.ok) {
			throw new SemanticBatchError('semantic.revision_conflict', 'A resource changed while the batch was being written; nothing was written. Read it again.', result.conflicts.map(conflict => ({ code: 'semantic.revision_conflict', path: jsonPointer('/expectedRevisions', conflict.id), message: `${conflict.id} changed while the batch was being written; read it again.` })))
		}
		return result.results.map((item, index) => ({ kind: item.kind as SemanticStoredKind, id: item.id, action: writes[index]!.operation.action, revision: item.revision }))
	}

	/**
	 * 這一批建立或改寫（不是軟刪除、復原）的每一份 Lifecycle 的建議性檢查結果（D241）。寫入時的內容檢查已經跑過同一份模型的
	 * `define()`（依 digest 快取），這裡多跑的是 `verifyAssertions`。
	 */
	/** 這一批改到的 Lifecycle 不超過 {@link MAX_SEMANTIC_BATCH_LIFECYCLES} 份；在交給儲存引擎（跑 `define()`）之前檢查。 */
	checkLifecycleCount(): void {
		const touched = [...this.resources.values()].filter(working => working.kind === LIFECYCLE_RESOURCE_KIND && working.touched.length > 0)
		if (touched.length > MAX_SEMANTIC_BATCH_LIFECYCLES)
			throw invalid('The batch changes too many Lifecycles.', [{ code: 'semantic.batch_too_many_lifecycles', path: '/operations', message: `The batch creates or changes ${touched.length} Lifecycles; a batch changes at most ${MAX_SEMANTIC_BATCH_LIFECYCLES}, because each one is checked by the Lifecycle model check before it is written. Split it into several batches.` }])
	}

	lifecycleDiagnostics(): readonly SemanticBatchDiagnostic[] {
		const result: SemanticBatchDiagnostic[] = []
		for (const working of this.resources.values()) {
			if (working.kind !== LIFECYCLE_RESOURCE_KIND || working.touched.length === 0 || working.lifecycle !== undefined) continue
			for (const finding of checkLifecycle(working.data).findings) result.push({ ...finding, resource: { kind: LIFECYCLE_RESOURCE_KIND, id: working.id } })
		}
		return result
	}

	// ---- 節點的查詢 ----

	/**
	 * 找出一個 ID：這一批的資源 → 其他資源 → 內嵌節點（先看這一批改過的版本）。同一個內嵌節點 ID 在幾個檔案裡（D255）時要用
	 * `owner` 指定是哪一份。
	 */
	private async resolve(id: string, path: string, owner?: string): Promise<Target> {
		if (!isUuidV7(id)) throw invalid('An internal ID is a lowercase UUIDv7 or a tmp: alias.', [{ code: 'semantic.invalid_id', path, message: `${id} is not an internal ID (a lowercase UUIDv7, D57) or a tmp: alias of this batch.` }])
		const ownerPath = path.replace(/\/[^/]+$/u, '/owner')
		const working = this.resources.get(id) ?? await this.loadResource(id)
		if (working) {
			if (owner !== undefined) throw invalid('owner is only for a Rule or Clause.', [{ code: 'semantic.invalid_value', path: ownerPath, message: `${id} is a ${working.kind}; owner only says which Feature or Contract a Rule or Clause is in.` }])
			return { type: 'resource', working }
		}
		const copies = await this.findEmbedded(id)
		if (copies.length === 0) {
			const alias = this.aliasOf.get(id)
			if (alias !== undefined) throw invalid(`${alias} is used before the operation that creates it.`, [{ code: 'semantic.alias_used_before_create', path, message: `${alias} is created by a later operation of this batch; an operation can act on a node only after the one that creates it (a relation may name it anywhere).` }])
			throw new SemanticBatchError('semantic.node_not_found', `${id} is not a semantic node in this change set.`, [{ code: 'semantic.node_not_found', path, message: `${id} is not a semantic node in this change set.` }])
		}
		if (owner !== undefined) {
			const chosen = copies.find(copy => copy.owner.id === owner)
			if (!chosen) throw invalid(`${id} is not in ${owner}.`, [{ code: 'semantic.invalid_owner', path: ownerPath, message: `${id} is not in ${owner}; it is in ${copies.map(copy => `${copy.owner.kind} ${copy.owner.id}`).join(', ')}.` }])
			return { type: 'embedded', ...chosen, others: copies.filter(copy => copy !== chosen) }
		}
		if (copies.length > 1)
			throw invalid(`${id} is in several files.`, [{ code: 'semantic.ambiguous_node', path, message: `${id} is in ${copies.map(copy => `${copy.owner.kind} ${copy.owner.id}`).join(' and ')} (D255); say which with owner. Delete one copy (op: delete with owner) to remove the duplicate.` }])
		return { type: 'embedded', ...copies[0]!, others: [] }
	}

	private async ownerOf(id: string, kind: 'feature' | 'contract', path: string): Promise<Working> {
		const target = await this.resolve(id, path)
		if (target.type === 'resource' && target.working.kind === kind) return target.working
		const actual = target.type === 'resource' ? target.working.kind : target.kind
		throw invalid(`The owner is not a ${kind}.`, [{ code: 'semantic.invalid_owner', path, message: `A ${kind === 'feature' ? 'Rule goes into a Feature' : 'Clause goes into a Contract'}; ${id} is a ${actual}.` }])
	}

	private async loadResource(id: string): Promise<Working | undefined> {
		const existing = this.resources.get(id)
		if (existing) return existing
		for (const kind of [...SEMANTIC_RESOURCE_KINDS, LIFECYCLE_RESOURCE_KIND] as const) {
			let stored: StoredResource | undefined
			try { stored = await this.engine.collection(kind).read(id) }
			catch (error) {
				if (error instanceof PersistenceError) throw new SemanticBatchError('semantic.unreadable_resource', `The ${kind} ${id} cannot be read (${error.code}); it was changed around the service.`, [])
				throw error
			}
			if (!stored) continue
			const working: Working = { kind, id, base: stored, data: stored.data, deleted: stored.deleted, touched: [] }
			this.resources.set(id, working)
			return working
		}
		return undefined
	}

	/** 這個 ID 的每一份內嵌節點（通常只有一份；D255 的重複有好幾份）。 */
	private async findEmbedded(id: string): Promise<readonly EmbeddedHit[]> {
		const inWorking = (working: Working): EmbeddedHit | undefined => {
			const node = nodesOf(working).find(item => item.id === id)
			return node && { owner: working, kind: working.kind === 'feature' ? 'rule' : 'clause', node }
		}
		const hits: EmbeddedHit[] = []
		for (const working of this.resources.values()) {
			const hit = inWorking(working)
			if (hit) hits.push(hit)
		}
		if (!this.embeddedOwners) {
			this.embeddedOwners = new Map()
			for (const [ownerId, stored] of await this.diskResources()) {
				for (const node of nodesOf({ kind: stored.kind, data: stored.data })) {
					if (typeof node.id !== 'string') continue
					const owners = this.embeddedOwners.get(node.id)
					if (owners) owners.push(ownerId)
					else this.embeddedOwners.set(node.id, [ownerId])
				}
			}
		}
		// 已經在這一批裡的資源以這一批的版本為準（例如已經搬走），前面找過了。
		for (const ownerId of this.embeddedOwners.get(id) ?? []) {
			if (this.resources.has(ownerId)) continue
			const owner = await this.loadResource(ownerId)
			const hit = owner && inWorking(owner)
			if (hit) hits.push(hit)
		}
		return hits
	}

	/**
	 * 磁碟上所有的 Feature 和 Contract（包括已軟刪除的），一批最多讀一次（第 1 階段還沒有衍生索引，P1-04）。讀不懂的檔案略過，
	 * 和儲存引擎的內容檢查一樣（`collections.ts`）。
	 */
	private async diskResources(): Promise<ReadonlyMap<string, StoredResource & Readonly<{ kind: SemanticResourceKind }>>> {
		if (this.disk) return this.disk
		const disk = new Map<string, StoredResource & Readonly<{ kind: SemanticResourceKind }>>()
		await this.engine.withReadLock(async () => {
			for (const kind of ['feature', 'contract'] as const) {
				const collection = this.engine.collection(kind)
				for (const id of await collection.idsUnlocked()) {
					try {
						const stored = await collection.readUnlocked(id)
						if (stored) disk.set(id, { ...stored, kind })
					}
					catch (error) {
						if (!(error instanceof PersistenceError)) throw error
					}
				}
			}
		})
		this.disk = disk
		return disk
	}

	// ---- 修改 ----

	/** 這個資源這一批還能改內容：沒有被軟刪除，這一批也沒有軟刪除或復原它。 */
	private editable(working: Working, index: number): Working {
		const at = `/operations/${index}`
		if (working.lifecycle !== undefined)
			throw invalid('A resource deleted or restored in this batch cannot be changed in the same batch.', [{ code: 'semantic.batch_conflicting_operations', path: at, message: `The ${working.kind} ${working.id} is ${working.lifecycle}d earlier in this batch; change it in another batch.` }])
		if (working.deleted)
			throw new SemanticBatchError('semantic.resource_deleted', `The ${working.kind} is deleted.`, [{ code: 'semantic.resource_deleted', path: at, message: `The ${working.kind} ${working.id} is deleted; restore it first (in an earlier batch).` }])
		return working
	}

	private liveNode(hit: EmbeddedHit, index: number): void {
		if (hit.node.deleted === true)
			throw new SemanticBatchError('semantic.resource_deleted', `The ${hit.kind} is deleted.`, [{ code: 'semantic.node_deleted', path: `/operations/${index}/id`, message: `The ${hit.kind} ${String(hit.node.id)} is deleted; restore it first (op: restore, D252).` }])
	}

	/** 資源的軟刪除或復原（D58）：儲存引擎一個資源一次只能做一件事，所以不和其他修改放在同一批。 */
	private lifecycle(working: Working, index: number, action: 'delete' | 'restore'): void {
		const at = `/operations/${index}`
		if (!working.base || working.lifecycle !== undefined || canonicalJsonStringify(working.data) !== canonicalJsonStringify(working.base.data))
			throw invalid(`A resource ${working.base ? 'changed' : 'created'} in this batch cannot be ${action}d in the same batch.`, [{ code: 'semantic.batch_conflicting_operations', path: at, message: `The ${working.kind} ${working.id} is ${working.base ? 'already changed' : 'created'} by this batch; ${action} it in another batch.` }])
		if (action === 'delete' && working.deleted)
			throw new SemanticBatchError('semantic.resource_deleted', `The ${working.kind} is already deleted.`, [{ code: 'semantic.resource_deleted', path: `${at}/id`, message: `The ${working.kind} ${working.id} is already deleted.` }])
		if (action === 'restore' && !working.deleted)
			throw invalid(`The ${working.kind} is not deleted.`, [{ code: 'semantic.resource_not_deleted', path: `${at}/id`, message: `The ${working.kind} ${working.id} is not deleted.` }])
		working.lifecycle = action
		working.deleted = action === 'delete'
		working.touched.push(index)
		working.lastFull = undefined
	}

	private prepare(index: number, kind: SemanticStoredKind, input: unknown, current: Working | undefined, options: SemanticPrepareOptions, map: (path: string) => string): ReturnType<typeof prepareSemanticData> {
		const carriedIds = options.carriedIds ? new Set([...this.carried, ...options.carriedIds]) : this.carried
		try {
			// Lifecycle 沒有內嵌節點和關係，內容原樣寫入（`lifecycle.ts`）；`define()` 由儲存引擎的內容檢查跑。
			if (kind === LIFECYCLE_RESOURCE_KIND) return prepareLifecycleData(input)
			return prepareSemanticData(this.generateId, kind, input, current && { id: current.id, data: current.data }, { ...options, carriedIds })
		}
		catch (error) {
			if (!(error instanceof SemanticValidationError)) throw error
			const where = current ? `${current.kind} ${current.id}` : `new ${kind}`
			throw new SemanticBatchError('semantic.invalid_node', `Operation ${index} is refused: ${error.message} Nothing was written.`, error.diagnostics.map((item) => {
				const path = map(item.path)
				return path === `/operations/${index}` && item.path !== '' ? { ...item, path, message: `${item.message} (${where} at ${item.path})` } : { ...item, path }
			}))
		}
	}

	/**
	 * 改一個 Feature、Contract 的內嵌節點列表（其他欄位不變）。`focus` 是這個操作的 `data` 寫的節點：它的診斷換回
	 * `/operations/<i>/data/…`；其他診斷指向整個操作，訊息帶上資源裡的位置。
	 */
	private editEmbedded(index: number, owner: Working, nodes: readonly Readonly<Record<string, unknown>>[], focus: string | undefined, options: SemanticPrepareOptions): void {
		const field = embeddedField(owner.kind)!
		const position = focus === undefined ? -1 : nodes.findIndex(node => node.id === focus)
		const pattern = new RegExp(`^/${field}/(\\d+)(/.*)?$`, 'u')
		const prepared = this.prepare(index, owner.kind, { ...liveInput(owner), [field]: nodes }, owner, options, (path) => {
			const match = pattern.exec(path)
			return match && Number(match[1]) === position ? `/operations/${index}/data${match[2] ?? ''}` : `/operations/${index}`
		})
		this.commit(owner, index, prepared.data, undefined)
	}

	private commit(working: Working, index: number, data: JsonObject, lastFull: Working['lastFull']): void {
		working.data = data
		working.touched.push(index)
		working.lastFull = lastFull
	}
}

/** 內嵌節點所在的欄位（Feature 的 `rules`、Contract 的 `clauses`）；其他資源（包括 Lifecycle）沒有。 */
function embeddedField(kind: SemanticStoredKind): 'rules' | 'clauses' | undefined {
	return kind === LIFECYCLE_RESOURCE_KIND ? undefined : EMBEDDED_FIELDS[kind]
}

function nodesOf(working: Readonly<{ kind: SemanticStoredKind; data: JsonObject }>): readonly Readonly<Record<string, unknown>>[] {
	const field = embeddedField(working.kind)
	const list = field ? working.data[field] : undefined
	return Array.isArray(list) ? (list as unknown[]).filter(isRecord) : []
}

function liveNodes(working: Working): readonly Readonly<Record<string, unknown>>[] {
	return nodesOf(working).filter(node => node.deleted !== true)
}

/** `nodes.ts` 的輸入：已刪除的內嵌節點省略（照原樣保留），其他照目前的版本。 */
function liveInput(working: Working): Record<string, unknown> {
	const field = embeddedField(working.kind)
	return field ? { ...working.data, [field]: liveNodes(working) } : { ...working.data }
}

function withoutDeleted(node: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const { deleted: _deleted, ...rest } = node
	void _deleted
	return rest
}

function invalid(message: string, diagnostics: readonly Diagnostic[]): SemanticBatchError {
	return new SemanticBatchError('semantic.invalid_batch', message, diagnostics)
}
