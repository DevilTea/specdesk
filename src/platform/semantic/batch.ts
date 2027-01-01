import type { ResourceRevision } from '../../application/dto/revisions'
import { canonicalJsonStringify } from '../../domain/canonical-json'
import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { BatchOperation, FileNativePersistence, StoredDocument, StoredResource } from '../../persistence/file-native'
import { isAnchorPredicateName, resolveAnchorPredicateName } from './anchor-predicate-key-view'
import { ANCHOR_ASSUME_INVALID } from './anchors'
import { missingFieldText, resolveShapeField } from './shape-anchors'
import { SEMANTIC_DIRECTORIES } from './collections'
import { decisionTableElements, decisionTableWhySlots, mapDecisionTableWhy } from './decision-table'
import { DEFINED_BY_FIELD } from './defined-by'
import { definedByHasNames, resolveDefinedByNames } from './defined-by-key-view'
import { convertDecisionTables, type DecisionTableConversion, type LifecycleModelLookup } from './decision-table-key-view'
import { EXAMPLES_FIELD, examplesElements } from './examples'
import { exampleColumnInfo, exampleColumnNumeric, keyToStoredValue, type ExampleLifecycleLookup } from './examples-columns'
import { convertExamples, resolveStepValues, type ExamplesConversion } from './examples-key-view'
import { inlineEnumValues, normalizeExpressionLiterals, ruleDefinitions, storedPredicateIssues } from './expression-format'
import { mapHappens } from './claim-format'
import { convertAnchorAssume, convertExpressions, type TakenIds } from './expression-key-view'
import { ExpressionWorld, type WorldResource } from './expression-world'
import { lookalikeMessage, markerCount, parseFragmentString, stripOutputFields } from './fragments'
import { checkLifecycle } from './lifecycle-check'
import { validateLifecycleElements, type LifecycleElements } from './lifecycle-elements'
import { lifecycleFromKeyView, lifecycleKeyViewPath, type KeyViewConversion } from './lifecycle-key-view'
import { lifecycleModelOf, type LifecycleModel } from './lifecycle-model'
import { mapStateNodes, resolveLifecycleRefsInput } from './lifecycle-refs'
import { isNameReference, NAME_SOURCE_KINDS, nameMatch, nameTableOf, overlayNameTable, resolveIn } from './names'
import { prepareSemanticData, type SemanticPrepareOptions } from './nodes'
import { INITIAL_FIELD, normalizeInitial, NOUN_INITIAL_INVALID } from './noun-state'
import { OPERATION_RESOURCE_KIND, OUTCOME_ELEMENT_KIND, operationFromKeyView, operationOutcomes, outcomeKeyMatch } from './operation'
import { tableDecidesOutcome } from './operation-table'
import { operationUnderTest, whenRefs } from './operation-under-test'
import { fieldKeysOf, mapLoosen, mapOnlyIfValues, nounTypeElements, nounTypeFromKeyView, resolveLoosenField, resolveOnlyIfValues, typeFieldsDeep, typeReferences, validateNounType, type StoredNounType } from './noun-type'
import { compareRules, evenRanks, isRank, rankBetween, ranksBetween } from './rule-rank'
import { CHAPTERS_RESOURCE_KIND, chaptersOf, chapterTitleIssues, validateChaptersData } from './chapters'
import { CLAIMS_OPEN } from './claims-open'
import {
	DERIVED_FROM_FIELD,
	FEATURE_CHAPTER_FIELD,
	FEATURE_KEY_SCENARIOS_FIELD,
	fragmentSlots,
	LIFECYCLE_RESOURCE_KIND,
	mapFragmentSlots,
	RULE_DECISION_TABLE_EXAMPLE_FIELD,
	RULE_PARENT_FIELD,
	SCENARIO_FIXTURES_FIELD,
	SCENARIO_SECTIONS,
	SEMANTIC_RESOURCE_KINDS,
	SemanticValidationError,
	type SemanticRelation,
	type SemanticResourceKind,
	type SemanticStoredKind,
} from './schema'

/**
 * 語意節點的批次寫入（P1-03、F-01；24 §1「語意節點的批次寫入工具」「基礎重構之後的批次寫入」，D67、D250、D321、D336；11 §2「搬移和
 * 重排」）。MCP 工具（`write_semantic_nodes`，`src/mcp/tools.ts`）透過變更集服務（`src/server/projects/semantic.ts`）在變更集的
 * worktree 上呼叫 {@link applySemanticBatch}。
 *
 * **一次呼叫是一個交易**：所有操作先依序套在記憶體裡的版本上（每個資源一份），每一步都經過 `nodes.ts` 的
 * {@link prepareSemanticData}（Rule 的位置、排序和單一寫入相同）；全部成功之後，每個改到的資源變成儲存引擎批次寫入（`writeBatch`）的
 * 一個操作，透過交易日誌一次套用（20 §7），崩潰後照日誌復原。任何一步失敗，包括儲存引擎的內容檢查和 revision 比對，整批都不寫入。
 *
 * **操作**（`op`；ID 的位置都可以寫同一批的暫時代號）：
 * - `create`：建立 Story、Feature、Rule、Scenario、名詞（F-02）、Lifecycle（`data` 不帶 `id`；Lifecycle 的 `data` 是 key 檢視，見下面）。Rule 的 `data` 帶 `parent`（所屬的
 *   Feature），不寫 `rank`；`place` 說放在哪裡（`{ first: true }`、`{ last: true }`、`{ before: <Rule> }`、`{ after: <Rule> }`，預設
 *   最後），工具算出 `rank`（11 §2、24 §1）。Feature 的 `data` 不帶 Rule：要一次建立 Feature 和它的 Rule，就在同一批裡分別建立，用
 *   暫時代號連起來。
 * - `update`：整份內容取代（ID 不變）。Rule 的 `parent`、`rank` 是位置：省略就沿用，寫了要和目前的值相同（`nodes.ts`），改位置用 `move`。
 *   Feature 的 `chapter`、`rank` 也一樣；存著的 Feature 沒有合法的 `rank`（D460 之前寫的）時由工具配發，放在同一組最後。
 * - `delete`、`restore`：照 D58 軟刪除、復原（Rule 也是自己的資源，D321）。
 * - `move`：Rule 換 `parent`（搬到另一個 Feature）、換位置（`place`），或兩者都換；ID 不變，只寫這條 Rule 的檔案（11 §2〔推得：D321、
 *   D67〕）。換 `parent` 沒有給 `place` 時放在最後；只給 `parent` 而且就是目前的 Feature 時不動。
 * - `relate`：在 `motivates`（Story）、`demonstrates`（Scenario）、`constrains`（Rule，D336）、`derivedFrom`（五種資源和 Lifecycle，
 *   P1-09）加上或拿掉目標；加上已經有的目標、拿掉沒有的目標都拒絕。選填的 `constrains`、`derivedFrom` 拿掉最後一個目標時整個欄位拿掉。
 * - **位置**：`before`、`after` 要是同一個 Feature 底下沒有帶刪除標記的 Rule（搬移時是目的地的 Feature），不能是要搬的 Rule 本身；
 *   位置只看沒有帶刪除標記的 Rule。鄰居同值（兩個變更集並行插入之後）時，工具在同一個交易裡只重新配發那一段同值的 Rule（插入點
 *   前面或後面比較少的那一邊）；排序鍵用完、或鄰居沒有合法的鍵時才把那個 Feature 底下沒有帶刪除標記的 Rule 全部重新配發（`rule-rank.ts`；
 *   內容不合法的不改寫，見 {@link reassignAround}）。這只改
 *   `rank`，不算修改（D254、D321），呼叫端不需要帶它們的 revision。要改寫的 Rule 衝突中時整批拒絕（`semantic.rank_conflicted`，帶不帶
 *   revision 都一樣：工具不代替人解決衝突〔推得：D230、D286〕）；要改寫的 Rule 在同一批裡被刪除或復原時也整批拒絕。
 * - `parent` 是結構性引用，照 D110 不在寫入時檢查（11 §2〔推得：D110、D321〕）：不存在或不是 Feature 時寫入成功，validate 報 error 擋
 *   merge；在已軟刪除的 Feature 底下建立、搬入或復原 Rule，寫入成功，Rule 實際上算已刪除，merge 只警告。
 * - **上限**：一批最多 {@link MAX_SEMANTIC_BATCH_OPERATIONS} 個操作、{@link MAX_SEMANTIC_BATCH_TARGETS} 個關係目標（包括範例資料的引用和
 *   片段陣列的引用）、{@link MAX_SEMANTIC_BATCH_LIFECYCLES} 份 Lifecycle，`expectedRevisions` 最多是操作數再加 100；
 *   單一關係最多 1000 個目標（`schema.ts`）。
 *
 * **暫時代號**（24 §1、D250）：`tmp:` 開頭，例如 `tmp:feature1`。交易一開始先替每個代號配發 ID（D134），再把所有寫內部 ID
 * 的位置（操作的 `id`、搬移的 `parent`、`place` 的 `before`、`after`、`relate` 的 `add`、`remove`，`data` 裡的關係、Rule 的 `parent`、
 * 決策表條件的 `lifecycleId`、`anchors[].lifecycleId`、Scenario 的 `eventPath.lifecycleId`、`fixtures`、`derivedFrom`、片段陣列的
 * 引用片段和字串裡的 `{{ref:tmp:…}}`）換成 ID，所以代號可以寫在定義它的操作之前（關係的目標、`parent`、`lifecycleId`）；直接操作一個節點（`update`、`move`
 * 的 `id`、`place` 的鄰居等）時，它要在這一步之前已經建立。代號重複、用了沒有定義的代號時整批拒絕；在建立它的操作之前就直接操作它，回
 * `semantic.alias_used_before_create`。真正的 ID 一律是 UUIDv7，不會和 `tmp:` 代號混淆。回應附上代號 → ID 的對照表。
 *
 * **`expectedRevisions`**：每個這一批會改到的既有資源都要帶讀到的 revision（以資源 ID 為 key；Rule 用自己的 revision，D230 照舊），
 * 沒帶或不是目前的 revision 都拒絕（`ExpectedRevisionMutation`、spec-tool）。衝突中的資源在 worktree 裡是目標分支的版本，所以照樣要帶
 * 它的 revision，帶我方的舊 revision 拒絕並標出衝突（D230）。也可以帶沒有改到的資源，當作「讀到的內容沒有變」的前提；
 * `expectedRevisions` 最多 {@link maxExpectedRevisions}。
 *
 * **片段陣列的字串寫法**（F-03；21 §2「MCP 的字串寫法」〔共識：D342〕，24 §1）：Rule 的 `statement`、名詞的 `definition` 可以寫片段陣列，
 * 也可以寫字串，字串在這裡換成片段（`fragments.ts` 的 `parseFragmentString`），之後的檢查和儲存只看片段（D324）。Scenario 的步驟
 * （F-06）一樣：一步可以寫成字串，或 `{ text: <字串或片段陣列> }`（11 §2〔推得：D342〕）。
 * - `{{ref:<X>}}` 的 `<X>` 是內部 ID、這一批的 `tmp:` 代號或名詞的 `key`。代號照上面的規則；片段陣列的 `ref` 也可以寫代號，但不能寫
 *   `key`（片段的 `ref` 是內部 ID，21 §2）。
 * - **`key` 的解析**〔推得：D250、D324、D341、D342〕：整批套用之後（和寫入時的名稱檢查一樣看整批之後的狀態，不論操作的先後，同一批
 *   建立或改名的名詞也算），用變更集的名稱表（`names.ts` 的 `nameTableOf`，一批只建一次，再疊上這一批改到的名詞）換成 ID；只解析沒有
 *   刪除的名詞（D341）。找不到（包括只有已刪除的名詞用這個名稱）或同名的超過一個時整批拒絕（`semantic.ref_key_unresolved`、
 *   `semantic.ref_key_ambiguous`），和沒有定義的代號一樣：引用不能默默失去追蹤，也不替呼叫端挑一個。套用期間 `key` 先換成這一批
 *   配發的暫時 ID，解析之後換掉，寫進檔案的一律是名詞的內部 ID。有讀不懂的名詞檔時（繞過服務的修改）不知道它用了什麼名稱，整批拒絕
 *   （`semantic.unreadable_resource`），不默默解析到另一個名詞。
 * - **名稱表在讀鎖裡建**，不在儲存引擎寫入的獨占鎖裡：正確性依賴同一個變更集的寫入由變更集服務的 `locks.run(id)` 串行化
 *   （`src/server/projects/change-sets.ts`）。即使有並行的寫入，引用存的是名詞的 ID，名詞之後改名或刪除都不會讓它指錯；結果和某個先後順序
 *   的串行執行相同（只有並行加上的同名可能漏判，由 validate 報 `validation.name_duplicate`）。
 * - 字串沒有跳脫；近似但不合法的標記照文字存，回應的 `diagnostics` 附上提示（`semantic.text_looks_like_ref`，建議性、資訊，不擋寫入）。
 *
 * **不擋寫入的**（D110）：關係和結構性引用（包括 `parent`）的目標不存在、已軟刪除。這一批裡的其他問題照 11 §2、D250 在寫入時拒絕。
 *
 * **Lifecycle**（P1-17、F-04b；24 §1 第 1 階段補充：「操作種類加上 Lifecycle 的建立、修改、軟刪除」）：`create` 的 `kind: 'lifecycle'`
 * （`data` 是 key 檢視，`lifecycle-key-view.ts`；可以帶 `alias`，同一批的錨點、決策表條件、`eventPath` 用代號寫 `lifecycleId`）、`update`
 * （整份取代，元素照 D342 對應：有 `id` 依 `id`，沒有 `id` 依同範圍同 `key`，找不到的 `key` 是新元素，既有元素沒出現就是移除）、
 * `delete`、`restore`；`move` 不適用，`relate` 只有 `derivedFrom`（P1-09）。內容檢查的錯誤和 `define()` 的 error 讓整批失敗（`semantic.invalid_node`，位置是
 * `/operations/<i>/data/...`）；`define()` 的 warning、assertion FAIL 和「檢查沒有完成」不擋寫入，附在回應的 `diagnostics`
 * （D241，11 §7.4）。一批裡建立或改寫的每一份 Lifecycle 都附上，內容和原本相同、沒有產生寫入時也附上。
 * - **先換 Lifecycle，再換引用**（F-04b，11 §7.3〔推得：D323〕）：套用操作之前，先依序把這一批的 Lifecycle 的 key 檢視換成元素格式
 *   （每份 Lifecycle 照這一批裡前一個版本或磁碟上的版本對應 ID），得到這一批套用之後的每份 Lifecycle；再把 Rule 的錨點、Scenario 的
 *   `eventPath` 裡寫成 `key`（或 `{ id, key }`）的引用換成元素 ID（`lifecycle-refs.ts`）。解析不到的 `key` 整批拒絕
 *   （`semantic.lifecycle_ref_unresolved`）；寫 ID 的引用原樣存，目標不存在照 D110 由 validate 報。之後的檢查和儲存只看 ID。
 *
 * **決策表**（W-03e；11 §8，`decision-table-key-view.ts`）：Rule 的 `decisionTable` 是 key 檢視（欄寫來源的名稱、`when` 以欄的顯示名稱為 key、
 * enum 寫傳輸值、Lifecycle 的 member 和狀態寫 `key`），和公式、Predicate 一樣等整批套用之後才換成存放的形式（欄可以讀同一批的公式和
 * Predicate，Lifecycle 是這一批套用之後的版本）；Lifecycle 欄的 `lifecycleId` 可以寫代號，規則和不可能的組合的 `why` 可以寫字串（照片段陣列
 * 的字串寫法）。解析不到或有歧義時整批拒絕（`semantic.decision_table_ref_unresolved`、`semantic.decision_table_ref_ambiguous`）。
 *
 * **例子表和值的佔位**（W-03f；11 §2「例子表」「值的佔位」，`examples-key-view.ts`）：Scenario 的 `examples` 是 key 檢視（欄寫來源的名稱、`values`、
 * `expect` 以欄的顯示名稱為 key、enum 寫傳輸值、list 的欄位寫 `key`、狀態寫 `key`），步驟的字串可以寫 `{{value:<欄的顯示名稱或欄 ID>}}`。兩者都等整批
 * 套用之後才換成存放的形式（欄可以讀同一批的公式、Predicate 和決策表）；狀態欄的 `lifecycleId` 可以寫代號。列的 ID 照 D356（帶回 ID、沒有 ID 時依
 * `title` 沿用）。解析不到或有歧義時整批拒絕（`semantic.examples_ref_unresolved`、`semantic.examples_ref_ambiguous`、`semantic.step_value_invalid`）。
 */

/** 暫時代號的格式（24 §1、D250）。 */
export const SEMANTIC_ALIAS_PATTERN = /^tmp:[A-Za-z0-9][\w.-]{0,63}$/u
const ALIAS_PREFIX = 'tmp:'

/** 一批最多幾個操作（防止一次呼叫佔住 worktree 太久；MCP 的請求另有 4 MiB 的上限）。 */
export const MAX_SEMANTIC_BATCH_OPERATIONS = 200

/**
 * 一批裡所有寫關係目標的位置加起來最多幾個（`data` 裡的關係、`add`、`remove`）。單一關係另有 `MAX_RELATION_TARGETS`（`schema.ts`，
 * 每一條寫入路徑都檢查）。都是實作的上限，不是規格（P1-03 review）。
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

/** 批次寫入操作的節點種類：五種語意節點（F-02 加上名詞）和 Lifecycle（P1-17）。 */
export type SemanticBatchKind = SemanticStoredKind

/** Rule 的位置（11 §2「`rank`」、24 §1）：最前、最後、某條 Rule 之前或之後。 */
export type RulePlace = Readonly<{ first: true }> | Readonly<{ last: true }> | Readonly<{ before: string }> | Readonly<{ after: string }>

/** 章的清單的一項（D460 第 (5) 點）：既有的章帶 `id`；新章沒有 `id`，可以帶暫時代號 `alias`。 */
export type ChapterInput = Readonly<{ id?: string; alias?: string; title: string }>

export type SemanticOperation =
	| Readonly<{ op: 'create'; kind: SemanticBatchKind; alias?: string; place?: RulePlace; data: Data }>
	| Readonly<{ op: 'update'; id: string; data: Data }>
	| Readonly<{ op: 'delete' | 'restore'; id: string }>
	| Readonly<{ op: 'move'; id: string; parent?: string; chapter?: string | null; place?: RulePlace }>
	| Readonly<{ op: 'chapters'; list: readonly ChapterInput[]; expectedRevision?: string }>
	| Readonly<{ op: 'relate'; id: string; relation: SemanticRelation; add?: readonly string[]; remove?: readonly string[] }>

export type SemanticBatchInput = Readonly<{
	operations: readonly SemanticOperation[]
	expectedRevisions?: Readonly<Record<string, string>>
}>

export type SemanticBatchOptions = Readonly<{
	/** 變更集裡衝突中的語意資源的 ID（D230）。 */
	conflicted?: ReadonlySet<string>
	/** 主張（`expression.claims`）開放了沒有；檢查做好之前只有測試傳 `true`，產品沒有地方打開（17 §9.1〔共識：D563〕）。 */
	claims?: boolean
}>

/** 一個操作作用到的節點；`chapters` 操作的 `kind`、`id` 都是 `chapters`。 */
export type SemanticOperationResult = Readonly<{
	index: number
	op: SemanticOperation['op']
	kind: SemanticBatchKind | typeof CHAPTERS_RESOURCE_KIND
	id: string
}>

export type SemanticBatchResult = Readonly<{
	/** 暫時代號 → 配發的 ID。 */
	aliases: Readonly<Record<string, string>>
	operations: readonly SemanticOperationResult[]
	/** 實際寫入的資源和寫入後的 revision；內容沒有改變的資源不列出。重新配發排序鍵的 Rule 也在這裡。 */
	resources: readonly Readonly<{ kind: SemanticStoredKind | typeof CHAPTERS_RESOURCE_KIND; id: string; action: BatchOperation['action']; revision: ResourceRevision }>[]
	/**
	 * 不擋寫入的檢查結果（D241）：這一批建立或改寫的 Lifecycle 的 `define()` warning、assertion FAIL、「檢查沒有完成」
	 * （`lifecycle-check.ts`）。`path` 是 key 檢視裡的名稱位置（`/machines/<機器 key>/...`，D353），`resource` 是哪一份。
	 */
	diagnostics: readonly SemanticBatchDiagnostic[]
}>

/**
 * 不擋寫入的檢查結果：Lifecycle 的檢查（`lifecycle-check.ts`，`level` 是 `invalid` 或 `advisory`），以及片段陣列字串裡近似但不合法的
 * 標記（`semantic.text_looks_like_ref`，`path` 是請求裡的位置，D342）。`resource` 是哪一個資源。
 */
export type SemanticBatchDiagnostic = Diagnostic & Readonly<{ level: 'invalid' | 'advisory'; kind?: DiagnosticKind; assertion?: string; resource: Readonly<{ kind: SemanticStoredKind; id: string }> }>

export type SemanticBatchErrorCode =
	| 'semantic.invalid_batch'
	| 'semantic.invalid_node'
	| 'semantic.node_not_found'
	| 'semantic.resource_deleted'
	| 'semantic.revision_conflict'
	| 'semantic.unreadable_resource'
	| 'semantic.rank_conflicted'

export const SEMANTIC_BATCH_ERROR_HTTP_STATUS: Readonly<Record<SemanticBatchErrorCode, number>> = Object.freeze({
	'semantic.invalid_batch': 400,
	'semantic.invalid_node': 400,
	'semantic.node_not_found': 404,
	'semantic.resource_deleted': 409,
	'semantic.revision_conflict': 409,
	'semantic.unreadable_resource': 409,
	'semantic.rank_conflicted': 409,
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

/** 一個操作的兩份清單列了同一個名詞（`operation.ts`）：訊息說的是名詞，用名稱（{@link Batch.withNounNames}）。 */
const NOUN_CONFLICT_CODES: ReadonlySet<string> = new Set(['semantic.operation_choice_conflict', 'semantic.operation_returns_param', 'semantic.operation_returns_changed'])
const UUID_IN_TEXT = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu

/** 套用一批操作；整批成功才寫入。拒絕時丟出 {@link SemanticBatchError}。 */
export async function applySemanticBatch(engine: FileNativePersistence, input: SemanticBatchInput, options: SemanticBatchOptions = {}): Promise<SemanticBatchResult> {
	if (input.operations.length === 0 || input.operations.length > MAX_SEMANTIC_BATCH_OPERATIONS)
		throw invalid(`A batch has 1 to ${MAX_SEMANTIC_BATCH_OPERATIONS} operations.`, [{ code: 'semantic.batch_size', path: '/operations', message: `A batch has 1 to ${MAX_SEMANTIC_BATCH_OPERATIONS} operations; split larger work into several batches.` }])
	const targets = countTargets(input.operations)
	if (targets > MAX_SEMANTIC_BATCH_TARGETS)
		throw invalid('The batch names too many relation targets, example data references and fragment references.', [{ code: 'semantic.batch_too_large', path: '/operations', message: `The batch names ${targets} relation targets, example data references and fragment references; a batch has at most ${MAX_SEMANTIC_BATCH_TARGETS}. Split it into several batches.` }])
	const revisionKeys = Object.keys(input.expectedRevisions ?? {}).length
	const maxRevisions = maxExpectedRevisions(input.operations.length)
	if (revisionKeys > maxRevisions)
		throw invalid('expectedRevisions names too many resources.', [{ code: 'semantic.too_many_revisions', path: '/expectedRevisions', message: `expectedRevisions has ${revisionKeys} entries; a batch of ${input.operations.length} operations takes at most ${maxRevisions} (one per operation for the resource it changes, plus ${EXTRA_EXPECTED_REVISIONS} unchanged ones as preconditions).` }])
	const generateId = () => engine.generateId()
	const resolved = resolveAliases(input.operations, generateId, options.claims ?? CLAIMS_OPEN)
	const batch = new Batch(engine, generateId, new Map([...resolved.aliases].map(([alias, id]) => [id, alias])), options.conflicted ?? new Set(), resolved.aliases, options.claims ?? CLAIMS_OPEN)
	const results: SemanticOperationResult[] = []
	await batch.prepareLifecycles(resolved.operations, resolved.assigned)
	const operations = await batch.resolveLifecycleRefs(resolved.operations, resolved.assigned)
	try {
		for (const [index, operation] of operations.entries()) results.push(await batch.apply(index, operation, resolved.assigned.get(index)))
	}
	catch (error) {
		throw await batch.withNounNames(error, resolved.keys)
	}
	await batch.resolveKeys(resolved.keys)
	await batch.resolveExpressions()
	batch.checkLifecycleCount()
	const writes = await batch.plan(input.expectedRevisions ?? {}, options.conflicted ?? new Set())
	const resources = await batch.write(writes, batch.planChapters()).catch(async (error: unknown) => { throw await batch.withNounNames(error, resolved.keys) })
	const hints = resolved.hints.map((hint): SemanticBatchDiagnostic => ({ code: 'semantic.text_looks_like_ref', path: hint.path, message: hint.message, level: 'advisory', kind: 'information', resource: { kind: results[hint.index]!.kind as SemanticStoredKind, id: results[hint.index]!.id } }))
	return { aliases: Object.fromEntries(resolved.aliases), operations: results, resources, diagnostics: [...hints, ...batch.lifecycleDiagnostics()] }
}

/** `expectedRevisions` 裡沒有改到、只當前提的資源最多幾個（另外加上每個操作改到的資源）。 */
export const EXTRA_EXPECTED_REVISIONS = 100

/** 一批 `count` 個操作的 `expectedRevisions` 最多幾個：一個操作改到一個資源，再加前提用的資源。 */
export function maxExpectedRevisions(count: number): number {
	return count + EXTRA_EXPECTED_REVISIONS
}

const RELATION_KEYS = ['motivates', 'demonstrates', 'constrains'] as const

/** 一批裡寫關係目標的位置總數（{@link MAX_SEMANTIC_BATCH_TARGETS}）。 */
function countTargets(operations: readonly SemanticOperation[]): number {
	const length = (value: unknown) => Array.isArray(value) ? value.length : 0
	let total = 0
	for (const operation of operations) {
		if (operation.op === 'relate') total += length(operation.add) + length(operation.remove)
		if (operation.op !== 'create' && operation.op !== 'update') continue
		for (const key of RELATION_KEYS) total += length(operation.data[key])
		total += length(operation.data[SCENARIO_FIXTURES_FIELD])
		total += length(operation.data[DERIVED_FROM_FIELD])
		total += length(operation.data[FEATURE_KEY_SCENARIOS_FIELD])
		// 片段陣列的引用（F-03、F-06）：字串裡不同的 `{{ref:…}}`，或片段陣列裡的引用片段；Scenario 的步驟每一步各算。
		const refCount = (value: unknown) => typeof value === 'string' ? markerCount(value) : Array.isArray(value) ? value.filter(fragment => isRecord(fragment) && Object.hasOwn(fragment, 'ref')).length : 0
		for (const field of FRAGMENT_INPUT_FIELDS) total += refCount(operation.data[field])
		for (const slot of decisionTableWhySlots(operation.data.decisionTable)) total += refCount(slot.value)
		for (const section of SCENARIO_SECTIONS) {
			const list = operation.data[section]
			if (Array.isArray(list)) for (const step of list) total += refCount(isRecord(step) ? step.text : step)
		}
	}
	return total
}

/**
 * 存片段陣列、接受字串寫法的欄位（Rule 的 `statement`、名詞的 `definition`）；Scenario 的步驟在 {@link SCENARIO_SECTIONS} 的每一步。
 * 欄位名稱只屬於一種節點（`update` 的種類要讀了才知道，所以照欄位名稱轉換），其他種類寫了由內容檢查拒絕。
 */
const FRAGMENT_INPUT_FIELDS: readonly string[] = Object.freeze(['statement', 'definition'])

/** 字串寫法的語法：`tmp:` 代號和名詞的 `key`（`fragments.ts` 的 `parseFragmentString`）。 */
const FRAGMENT_SYNTAX = Object.freeze({ isAlias: (value: string) => SEMANTIC_ALIAS_PATTERN.test(value), isKey: isNameReference })
/** Scenario 的步驟另外接受值的佔位 `{{value:<欄>}}`（W-03f）。 */
const STEP_SYNTAX = Object.freeze({ ...FRAGMENT_SYNTAX, valueMarkers: true })
/** Rule 的 statement（W-08）：`{{number:…}}`、`{{plain:…}}` 換成數值片段和純文字片段（21 §2「數值和純文字的標記」）。 */
const STATEMENT_SYNTAX = Object.freeze({ ...FRAGMENT_SYNTAX, markedText: true })

// ---- 暫時代號 ----

/**
 * 用 `key` 寫的引用：比對用的名稱 → 寫的 `key`、套用期間的暫時 ID、出現的位置。`paths` 是字串裡的 `{{ref:key}}`（F-03），`setPaths` 是名詞型別裡
 * 集合的 `of`（D466），`refPaths` 是 list 的 ref 欄位的 `list`（D467），`fieldPaths` 是欄位的 `{ noun }`（D498 (3)）。
 */
type KeyReference = Readonly<{ key: string; placeholder: string; paths: string[]; setPaths: string[]; refPaths: string[]; fieldPaths: string[]; nounPaths: string[]; operationPaths: string[]; whenPaths: string[] }>

/**
 * 一個用 `key` 寫的引用的空白紀錄（{@link KeyReference}）。`nounPaths` 是操作的 `params`、`changes`、`returns`、`choices`（D463、D524），`operationPaths` 是錨點的 `operationId`（D463、D489），
 * `whenPaths` 是 Scenario `when` 步驟的 `{{ref:…}}`（名詞或受測的操作，D490 (1)）。
 */
function keyReference(key: string, placeholder: string): KeyReference {
	return { key, placeholder, paths: [], setPaths: [], refPaths: [], fieldPaths: [], nounPaths: [], operationPaths: [], whenPaths: [] }
}

/** 近似但不合法的標記（照文字存，回應附提示）：哪一個操作、請求裡的位置。 */
type InputHint = Readonly<{ index: number; path: string; message: string }>

type Resolved = Readonly<{
	operations: readonly SemanticOperation[]
	aliases: ReadonlyMap<string, string>
	/** 操作的 `alias` 配發的 ID（以操作的位置為 key）。 */
	assigned: ReadonlyMap<number, string>
	/** 字串裡用名詞 `key` 寫的引用，整批套用之後解析（{@link Batch.resolveKeys}）。 */
	keys: ReadonlyMap<string, KeyReference>
	hints: readonly InputHint[]
}>

/** 先替每個代號配發 ID，再把所有寫 ID 的位置換成 ID（24 §1：交易裡先配發 ID、再換掉代號）。 */
function resolveAliases(operations: readonly SemanticOperation[], generateId: () => string, claims: boolean): Resolved {
	const issues: Diagnostic[] = []
	const aliases = new Map<string, string>()
	const assigned = new Map<number, string>()
	// 第一輪：定義。章的清單裡的新章也可以帶代號（D460 第 (5) 點）。
	for (const [index, operation] of operations.entries()) {
		if (operation.op === 'chapters' && Array.isArray(operation.list)) {
			for (const [at, item] of operation.list.entries()) {
				if (!isRecord(item) || item.alias === undefined) continue
				const path = `/operations/${index}/list/${at}/alias`
				if (typeof item.alias !== 'string' || !SEMANTIC_ALIAS_PATTERN.test(item.alias)) issues.push({ code: 'semantic.invalid_alias', path, message: 'An alias is tmp: followed by 1–64 letters, digits, ".", "_" or "-", starting with a letter or digit (24 §1).' })
				else if (aliases.has(item.alias)) issues.push({ code: 'semantic.alias_duplicate', path, message: `${item.alias} is defined more than once in this batch (D250).` })
				else aliases.set(item.alias, generateId())
			}
			continue
		}
		if (operation.op !== 'create' || operation.alias === undefined) continue
		const path = `/operations/${index}/alias`
		if (typeof operation.alias !== 'string' || !SEMANTIC_ALIAS_PATTERN.test(operation.alias)) {
			issues.push({ code: 'semantic.invalid_alias', path, message: 'An alias is tmp: followed by 1–64 letters, digits, ".", "_" or "-", starting with a letter or digit (24 §1).' })
			continue
		}
		if (aliases.has(operation.alias)) {
			issues.push({ code: 'semantic.alias_duplicate', path, message: `${operation.alias} is defined more than once in this batch (D250).` })
			continue
		}
		const id = generateId()
		aliases.set(operation.alias, id)
		assigned.set(index, id)
	}
	// 第二輪：換掉代號。
	const ref = (value: unknown, path: string, undefinedMessage?: string): unknown => {
		if (typeof value !== 'string' || !value.startsWith(ALIAS_PREFIX)) return value
		const id = aliases.get(value)
		if (id === undefined) issues.push({ code: 'semantic.alias_undefined', path, message: undefinedMessage ?? `${value} is not defined in this batch; define it with alias on a create operation (D250).` })
		return id ?? value
	}
	const refs = (value: unknown, path: string, undefinedMessage?: (alias: unknown) => string): unknown => Array.isArray(value) ? value.map((item, index) => ref(item, `${path}/${index}`, undefinedMessage?.(item))) : value
	// 片段陣列（F-03；Rule 的 statement、名詞的 definition）：字串換成片段（21 §2「MCP 的字串寫法」，D342），引用片段裡的代號換成 ID
	// （24 §1 列出的寫內部 ID 的位置之一）。沒有定義的代號照 `ref` 記下錯誤、整批拒絕；同一段字串裡重複的同一個代號只報一次。名詞的
	// `key` 先換成暫時 ID，整批套用之後才解析（{@link Batch.resolveKeys}）。
	const keys = new Map<string, KeyReference>()
	const hints: InputHint[] = []
	const fragments = (value: unknown, path: string, index: number, place: 'step' | 'when' | 'statement' | 'other' = 'other'): unknown => {
		if (Array.isArray(value)) {
			return value.map((fragment, at) => isRecord(fragment) && typeof fragment.ref === 'string' && fragment.ref.startsWith(ALIAS_PREFIX) ? { ...fragment, ref: ref(fragment.ref, `${path}/${at}/ref`) } : fragment)
		}
		if (typeof value !== 'string') return value
		const parsed = parseFragmentString(value, place === 'step' || place === 'when' ? STEP_SYNTAX : place === 'statement' ? STATEMENT_SYNTAX : FRAGMENT_SYNTAX)
		for (const item of parsed.lookalikes) hints.push({ index, path, message: lookalikeMessage(item) })
		const reported = new Set<string>()
		return parsed.pieces.map((piece) => {
			if ('text' in piece) return { text: piece.text }
			// 值的佔位（W-03f）：名稱先原樣放著，例子表換成存放的形式之後才換成欄 ID（{@link Batch.resolveExpressions}）。
			if ('valueName' in piece) return { value: piece.valueName }
			// 數值片段和純文字片段（W-08）：原文照寫的存。
			if ('number' in piece || 'plain' in piece) return piece
			const target = piece.pending
			if (target.type === 'id') return { ref: target.id }
			if (target.type === 'alias') {
				const id = aliases.get(target.alias)
				if (id === undefined && !reported.has(target.alias)) ref(target.alias, path)
				reported.add(target.alias)
				return { ref: id ?? target.alias }
			}
			const match = nameMatch(target.key)
			let entry = keys.get(match)
			if (!entry) keys.set(match, entry = keyReference(target.key, generateId()))
			// `when` 步驟的引用可以是名詞或受測的操作（D490 (1)），其他位置只能是名詞。
			const list = place === 'when' ? entry.whenPaths : entry.paths
			if (!list.includes(path)) list.push(path)
			return { ref: entry.placeholder }
		})
	}
	// 決策表（W-03e，11 §8）：Lifecycle 欄的 `lifecycleId`（24 §1 列出的寫內部 ID 的位置之一），可以直接寫在欄上或寫在 `source` 裡；
	// 規則和不可能的組合的 `why` 是片段陣列，字串照上面的寫法換成片段。
	const table = (value: unknown, path: string, index: number): unknown => {
		if (!isRecord(value)) return value
		const copy: Record<string, unknown> = { ...value }
		if (Array.isArray(value.inputs)) {
			copy.inputs = value.inputs.map((column, at) => {
				if (!isRecord(column)) return column
				if (Object.hasOwn(column, 'lifecycleId')) return { ...column, lifecycleId: ref(column.lifecycleId, `${path}/inputs/${at}/lifecycleId`) }
				if (isRecord(column.source) && Object.hasOwn(column.source, 'lifecycleId')) return { ...column, source: { ...column.source, lifecycleId: ref(column.source.lifecycleId, `${path}/inputs/${at}/source/lifecycleId`) } }
				return column
			})
		}
		return mapDecisionTableWhy(copy, (why, whyPath) => fragments(why, `${path}${whyPath.slice('/decisionTable'.length)}`, index))
	}
	// 用 `key` 寫的名詞、操作（D463）：ID 照寫、`tmp:` 代號換成 ID、其他字串先換成暫時 ID，整批套用之後才解析（{@link Batch.resolveKeys}）。
	const keyed = (value: unknown, path: string, kind: 'nounPaths' | 'operationPaths'): unknown => {
		const written = isRecord(value) && Object.keys(value).every(field => field === 'id' || field === 'key') ? (typeof value.id === 'string' ? value.id : value.key) : value
		const isId: boolean = isUuidV7(written)
		if (typeof written !== 'string' || isId) return written
		if (written.startsWith(ALIAS_PREFIX)) return ref(written, path)
		const match = nameMatch(written)
		let entry = keys.get(match)
		if (!entry) keys.set(match, entry = keyReference(written, generateId()))
		entry[kind].push(path)
		return entry.placeholder
	}
	const nounList = (value: unknown, path: string): unknown => Array.isArray(value) ? value.map((item, index) => keyed(item, `${path}/${index}`, 'nounPaths')) : value
	// Rule 的 `anchors[].lifecycleId`（P1-18、11 §7.3；24 §1 列出的寫內部 ID 的位置之一）；錨在操作上的 `operationId`（D463）、錨在名詞上的 `nounId` 也可以寫 `key`。
	const anchors = (value: unknown, path: string): unknown => Array.isArray(value)
		? value.map((anchor, index) => {
			if (!isRecord(anchor)) return anchor
			if (Object.hasOwn(anchor, 'operationId')) return { ...anchor, operationId: keyed(anchor.operationId, `${path}/${index}/operationId`, 'operationPaths') }
			if (Object.hasOwn(anchor, 'nounId')) return { ...anchor, nounId: keyed(anchor.nounId, `${path}/${index}/nounId`, 'nounPaths') }
			return Object.hasOwn(anchor, 'lifecycleId') ? { ...anchor, lifecycleId: ref(anchor.lifecycleId, `${path}/${index}/lifecycleId`) } : anchor
		})
		: value
	// 操作（D463）：`params`、結果的 `changes`、`returns` 寫名詞，`choices` 寫 `{ noun, fresh? }` 或只寫名詞（存成 `{ noun }`，D524）；`events[].lifecycleId`、`creates` 寫 Lifecycle 的 ID 或代號。
	const outcomes = (value: unknown, path: string): unknown => Array.isArray(value)
		? value.map((outcome, index) => {
			if (!isRecord(outcome)) return outcome
			const at = `${path}/${index}`
			const copy: Record<string, unknown> = { ...outcome }
			if (Object.hasOwn(copy, 'changes')) copy.changes = nounList(copy.changes, `${at}/changes`)
			if (Object.hasOwn(copy, 'returns')) copy.returns = nounList(copy.returns, `${at}/returns`)
			if (Array.isArray(copy.choices)) {
				copy.choices = copy.choices.map((choice, position) => {
					const only = typeof choice === 'string' || (isRecord(choice) && !Object.hasOwn(choice, 'noun') && Object.keys(choice).length > 0 && Object.keys(choice).every(field => field === 'id' || field === 'key'))
					if (only) return { noun: keyed(choice, `${at}/choices/${position}`, 'nounPaths') }
					return isRecord(choice) && Object.hasOwn(choice, 'noun') ? { ...choice, noun: keyed(choice.noun, `${at}/choices/${position}/noun`, 'nounPaths') } : choice
				})
			}
			if (Array.isArray(copy.events)) copy.events = copy.events.map((event, position) => isRecord(event) && Object.hasOwn(event, 'lifecycleId') ? { ...event, lifecycleId: ref(event.lifecycleId, `${at}/events/${position}/lifecycleId`) } : event)
			if (Object.hasOwn(copy, 'creates')) copy.creates = ref(copy.creates, `${at}/creates`)
			return copy
		})
		: value
	// 名詞型別裡集合的 `of`（D466，24 §1 列出的寫內部 ID 的位置之一）：ID 照寫、`tmp:` 代號換成 ID、其他字串是名詞的 `key`，先換成暫時 ID，整批套用之後
	// 才解析（{@link Batch.resolveKeys}）。list 的欄位也可以是集合。
	// list 的 ref 欄位的 `list`（D467）和集合的 `of` 一樣：ID 照寫、`tmp:` 代號換成 ID、其他字串是名詞的 `key`。
	const refList = (value: Record<string, unknown>, path: string): unknown => {
		const written = isUuidV7(value.list)
		const list: unknown = value.list
		if (typeof list !== 'string' || written) return value
		if (list.startsWith(ALIAS_PREFIX)) return { ...value, list: ref(list, `${path}/list`) }
		const match = nameMatch(list)
		let entry = keys.get(match)
		if (!entry) keys.set(match, entry = keyReference(list, generateId()))
		entry.refPaths.push(`${path}/list`)
		return { ...value, list: entry.placeholder }
	}
	// 欄位沿用另一個名詞的型別（`{ noun }`，D498 (3)）：寫法和上面相同。
	const fieldNoun = (value: Record<string, unknown>, path: string): unknown => {
		const id = isUuidV7(value.noun)
		const written: unknown = value.noun
		if (typeof written !== 'string' || id) return value
		if (written.startsWith(ALIAS_PREFIX)) return { ...value, noun: ref(written, `${path}/noun`) }
		const match = nameMatch(written)
		let entry = keys.get(match)
		if (!entry) keys.set(match, entry = keyReference(written, generateId()))
		entry.fieldPaths.push(`${path}/noun`)
		return { ...value, noun: entry.placeholder }
	}
	const setOf = (value: unknown, path: string): unknown => {
		if (!isRecord(value)) return value
		// 整個型別由另一個名詞放寬而來（`{ noun, loosen }`）。
		if (Object.hasOwn(value, 'noun')) return fieldNoun(value, path)
		if ((value.type === 'list' || value.type === 'record') && Array.isArray(value.fields)) {
			return { ...value, fields: value.fields.map((field, at) => {
				if (!isRecord(field) || !isRecord(field.type)) return field
				const typeAt = `${path}/fields/${at}/type`
				return { ...field, type: field.type.type === 'ref' ? refList(field.type, typeAt) : Object.hasOwn(field.type, 'noun') ? fieldNoun(field.type, typeAt) : setOf(field.type, typeAt) }
			}) }
		}
		// 直接寫的元素型別（補格式組 2d）：ref 的 `list` 和欄位的一樣。
		if (value.type === 'set' && isRecord(value.of)) return value.of.type === 'ref' ? { ...value, of: refList(value.of, `${path}/of`) } : value
		const written = isUuidV7(value.of)
		const of: unknown = value.of
		if (value.type !== 'set' || typeof of !== 'string' || written) return value
		if (of.startsWith(ALIAS_PREFIX)) return { ...value, of: ref(of, `${path}/of`) }
		const match = nameMatch(of)
		let entry = keys.get(match)
		if (!entry) keys.set(match, entry = keyReference(of, generateId()))
		entry.setPaths.push(`${path}/of`)
		return { ...value, of: entry.placeholder }
	}
	const data = (value: Data, path: string, index: number): Data => {
		const copy: Record<string, unknown> = { ...value }
		// 只有名詞有頂層的 `type`。
		if (isRecord(copy.type)) copy.type = setOf(copy.type, `${path}/type`)
		for (const key of RELATION_KEYS) {
			if (Object.hasOwn(copy, key)) copy[key] = refs(copy[key], `${path}/${key}`)
		}
		// Feature 的關鍵情境和所屬的章（D460）：同一批建立 Feature 和它的 Scenario、章時可以寫代號。
		if (Object.hasOwn(copy, FEATURE_KEY_SCENARIOS_FIELD)) copy[FEATURE_KEY_SCENARIOS_FIELD] = refs(copy[FEATURE_KEY_SCENARIOS_FIELD], `${path}/${FEATURE_KEY_SCENARIOS_FIELD}`)
		if (Object.hasOwn(copy, FEATURE_CHAPTER_FIELD)) copy[FEATURE_CHAPTER_FIELD] = ref(copy[FEATURE_CHAPTER_FIELD], `${path}/${FEATURE_CHAPTER_FIELD}`)
		// Rule 的 `parent`（F-01，24 §1：同一批建立 Feature 和它的 Rule，用暫時代號連起來）。
		if (Object.hasOwn(copy, RULE_PARENT_FIELD)) copy[RULE_PARENT_FIELD] = ref(copy[RULE_PARENT_FIELD], `${path}/${RULE_PARENT_FIELD}`)
		// Scenario 引用的範例資料（P1-08，D91；結構性引用）。範例資料不在這個工具建立（24 §1〔推得：D250〕：先用自己的工具建立、
		// 再用 ID 引用），代號只會換成這一批的語意節點，種類不對由 validate 報；沒有定義的代號說明要先用 create_fixture。
		if (Object.hasOwn(copy, SCENARIO_FIXTURES_FIELD)) copy[SCENARIO_FIXTURES_FIELD] = refs(copy[SCENARIO_FIXTURES_FIELD], `${path}/${SCENARIO_FIXTURES_FIELD}`, alias => `${String(alias)} is not defined in this batch. Example data is not created by this tool: create it first with create_fixture and put its ID in fixtures (24 §1).`)
		// 語意節點的來源主題（P1-09，D63）。主題不在這個工具建立（和範例資料一樣有自己的工具，24 §1），代號只會換成這一批的語意節點，
		// 種類不對在寫入時拒絕；沒有定義的代號說明要先用 create_topic。
		if (Object.hasOwn(copy, DERIVED_FROM_FIELD)) copy[DERIVED_FROM_FIELD] = refs(copy[DERIVED_FROM_FIELD], `${path}/${DERIVED_FROM_FIELD}`, alias => `${String(alias)} is not defined in this batch. Topics are not created by this tool: create the topic first with create_topic and put its ID in derivedFrom (24 §1).`)
		if (Object.hasOwn(copy, 'decisionTable')) copy.decisionTable = table(copy.decisionTable, `${path}/decisionTable`, index)
		for (const field of FRAGMENT_INPUT_FIELDS) {
			if (Object.hasOwn(copy, field)) copy[field] = fragments(copy[field], `${path}/${field}`, index, field === 'statement' ? 'statement' : 'other')
		}
		// Scenario 的步驟（F-06；11 §2、24 §1〔推得：D342〕）：一步可以寫成字串（就是它的 `text`），`text` 也可以寫字串，都照上面的
		// 字串寫法換成片段陣列。不是陣列的段落、其他形狀的步驟照原樣，由內容檢查拒絕。
		for (const section of SCENARIO_SECTIONS) {
			const list = copy[section]
			if (!Array.isArray(list)) continue
			copy[section] = list.map((step, at) => {
				const where = `${path}/${section}/${at}`
				const textAt = typeof step === 'string' ? where : `${where}/text`
				const place = section === 'when' ? 'when' as const : 'step' as const
				if (typeof step === 'string') return { text: fragments(step, where, index, place) }
				return isRecord(step) && Object.hasOwn(step, 'text') ? { ...step, text: fragments(step.text, textAt, index, place) } : step
			})
		}
		if (Object.hasOwn(copy, 'anchors')) copy.anchors = anchors(copy.anchors, `${path}/anchors`)
		// 運算式的 `{ state: { lifecycleId } }`（D463 (2)）：同一批建立的 Lifecycle 可以寫代號。
		for (const field of ['expression', 'anchors']) {
			if (Object.hasOwn(copy, field)) copy[field] = mapStateNodes(copy[field], `${path}/${field}`, (node, at) => ({ ...node, state: { ...node.state, lifecycleId: ref(node.state.lifecycleId, `${at}/state/lifecycleId`) } }))
		}
		// 效果的 `operationId`（D535）和錨點的一樣寫；只用來解析 `outcome`，不存（{@link Batch.effectOutcomeIds}）。
		if (isRecord(copy.expression) && Array.isArray(copy.expression.effects)) {
			copy.expression = { ...copy.expression, effects: copy.expression.effects.map((effect, at) => isRecord(effect) && Object.hasOwn(effect, 'operationId') ? { ...effect, operationId: keyed(effect.operationId, `${path}/expression/effects/${at}/operationId`, 'operationPaths') } : effect) }
		}
		// 主張的 `{ happens }` 的 `operationId`（17 §2）：這裡只換代號，名稱和運算式的引用一起解析（`expression-key-view.ts`）。
		if (claims && isRecord(copy.expression) && Object.hasOwn(copy.expression, 'claims')) {
			copy.expression = { ...copy.expression, claims: mapHappens(copy.expression.claims, `${path}/expression/claims`, (node, at) => typeof node.happens.operationId === 'string' && node.happens.operationId.startsWith(ALIAS_PREFIX) ? { ...node, happens: { ...node.happens, operationId: ref(node.happens.operationId, `${at}/happens/operationId`) } } : node) }
		}
		// 名詞、Lifecycle 的 `per`（17 §9.1）：`nounId` 寫名詞的 `key`、代號或 ID，`lifecycleId` 寫代號或 ID。
		if (isRecord(copy.per)) {
			copy.per = {
				...copy.per,
				...(Object.hasOwn(copy.per, 'nounId') ? { nounId: keyed(copy.per.nounId, `${path}/per/nounId`, 'nounPaths') } : {}),
				...(Object.hasOwn(copy.per, 'lifecycleId') ? { lifecycleId: ref(copy.per.lifecycleId, `${path}/per/lifecycleId`) } : {}),
			}
		}
		// 只有操作有 `params`、`outcomes`（D463）。
		if (Object.hasOwn(copy, 'params')) copy.params = nounList(copy.params, `${path}/params`)
		if (Object.hasOwn(copy, 'outcomes')) copy.outcomes = outcomes(copy.outcomes, `${path}/outcomes`)
		// 例子表的狀態欄的 `lifecycleId`（W-03f，D354；和決策表的 Lifecycle 欄一樣可以寫代號）。
		if (isRecord(copy[EXAMPLES_FIELD]) && Array.isArray((copy[EXAMPLES_FIELD] as Record<string, unknown>).inputs)) {
			const examples = copy[EXAMPLES_FIELD] as Record<string, unknown>
			copy[EXAMPLES_FIELD] = { ...examples, inputs: (examples.inputs as unknown[]).map((column, at) => {
				if (!isRecord(column)) return column
				if (Object.hasOwn(column, 'lifecycleId')) return { ...column, lifecycleId: ref(column.lifecycleId, `${path}/${EXAMPLES_FIELD}/inputs/${at}/lifecycleId`) }
				if (isRecord(column.source) && Object.hasOwn(column.source, 'lifecycleId')) return { ...column, source: { ...column.source, lifecycleId: ref(column.source.lifecycleId, `${path}/${EXAMPLES_FIELD}/inputs/${at}/source/lifecycleId`) } }
				return column
			}) }
		}
		// Scenario 的 `eventPath.lifecycleId`（P1-21、11 §7.5；24 §1 列出的寫內部 ID 的位置之一）。
		if (isRecord(copy.eventPath) && Object.hasOwn(copy.eventPath, 'lifecycleId')) copy.eventPath = { ...copy.eventPath, lifecycleId: ref(copy.eventPath.lifecycleId, `${path}/eventPath/lifecycleId`) }
		return copy
	}
	const place = (value: RulePlace | undefined, path: string): Readonly<{ place?: RulePlace }> => {
		if (!isRecord(value)) return value === undefined ? {} : { place: value }
		const copy: Record<string, unknown> = { ...value }
		for (const key of ['before', 'after']) {
			if (Object.hasOwn(copy, key)) copy[key] = ref(copy[key], `${path}/${key}`)
		}
		return { place: copy as RulePlace }
	}
	const result = operations.map((operation, index): SemanticOperation => {
		const at = `/operations/${index}`
		switch (operation.op) {
			case 'create':
				return { ...operation, ...place(operation.place, `${at}/place`), data: data(operation.data, `${at}/data`, index) }
			case 'update':
				return { ...operation, id: ref(operation.id, `${at}/id`) as string, data: data(operation.data, `${at}/data`, index) }
			case 'delete':
			case 'restore':
				return { ...operation, id: ref(operation.id, `${at}/id`) as string }
			case 'move':
				return { ...operation, id: ref(operation.id, `${at}/id`) as string, ...(operation.parent !== undefined ? { parent: ref(operation.parent, `${at}/parent`) as string } : {}), ...(typeof operation.chapter === 'string' ? { chapter: ref(operation.chapter, `${at}/chapter`) as string } : {}), ...place(operation.place, `${at}/place`) }
			case 'chapters':
				// 新章的代號在第一輪配發了 ID（{@link Batch.chapters} 照代號取用）；`id` 原樣，由它檢查。
				return operation
			case 'relate':
				return {
					...operation,
					id: ref(operation.id, `${at}/id`) as string,
					...(operation.add ? { add: refs(operation.add, `${at}/add`) as string[] } : {}),
					...(operation.remove ? { remove: refs(operation.remove, `${at}/remove`) as string[] } : {}),
				}
		}
	})
	if (issues.length > 0) throw invalid('The batch uses temporary aliases incorrectly; nothing was written.', issues)
	return { operations: result, aliases, assigned, keys, hints }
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
	/**
	 * 工具機械地改寫（重新配發排序鍵的 Rule）。呼叫端沒有直接操作它（`explicit` 是 false）時不要求帶 revision（衝突中的資源照樣要求，
	 * D230）。
	 */
	implicit: boolean
	/** 呼叫端的操作改過它。 */
	explicit: boolean
	/** 最後一個整份內容的操作（建立、整份改寫）之後沒有其他操作時，儲存引擎的診斷可以照它換回請求的位置。 */
	lastFull?: Readonly<{ index: number; mapPath: (path: string) => string }>
}

/**
 * 鄰居同值時要改的那一段（11 §2「`rank`」，設計提案 §1.5）：插入點前後的鄰居同值，只重新配發同值那一段裡插入點前面或後面的 Rule
 * （取比較少的那一邊，一樣多時取後面），新的鍵夾在那一段的上一個、下一個不同的鍵之間；其他 Rule 的檔案不動。做不到（鄰居不同值、
 * 鍵不合法或超過長度上限）時是 undefined，由呼叫端整個 Feature 重新配發。
 *
 * 搬移時（`moving` 是那條 Rule 原本的位置）改寫它沒有越過的那一邊：原本在這一段後面就改前面那一邊，原本在前面就改後面那一邊。被越過
 * 的鄰居鍵不變，diff 才推定成「搬的是這條 Rule」，不是被改寫的鄰居（`semantic-diff.ts` 的 `reordered`）。`avoid` 是它原本的鍵，新的
 * 鍵不用它。
 */
function tieReassignment(siblings: readonly Readonly<{ id: string; rank: string | undefined }>[], position: number, avoid: string | undefined, moving?: Readonly<{ id: string; rank: string }>): Readonly<{ rank: string; changes: readonly Readonly<{ id: string; from: string | undefined; to: string }>[] }> | undefined {
	const tied = siblings[position - 1]?.rank
	if (tied === undefined || siblings[position]?.rank !== tied) return undefined
	let start = position - 1
	while (start > 0 && siblings[start - 1]!.rank === tied) start -= 1
	let end = position
	while (end < siblings.length - 1 && siblings[end + 1]!.rank === tied) end += 1
	const before = siblings.slice(start, position)
	const after = siblings.slice(position, end + 1)
	const reassignAfter = () => {
		const ranks = avoiding(avoid, extra => ranksBetween(tied, siblings[end + 1]?.rank, after.length + 1 + extra))
		return ranks && { rank: ranks[0]!, changes: after.map((sibling, order) => ({ id: sibling.id, from: sibling.rank, to: ranks[order + 1]! })) }
	}
	const reassignBefore = () => {
		const ranks = avoiding(avoid, extra => ranksBetween(siblings[start - 1]?.rank, tied, before.length + 1 + extra))
		return ranks && { rank: ranks[before.length]!, changes: before.map((sibling, order) => ({ id: sibling.id, from: sibling.rank, to: ranks[order]! })) }
	}
	const run = siblings.slice(start, end + 1)
	const prefer = moving === undefined
		? (after.length <= before.length ? 'after' : 'before')
		: run.every(sibling => compareRules(moving, sibling) > 0) ? 'before' : run.every(sibling => compareRules(moving, sibling) < 0) ? 'after' : (after.length <= before.length ? 'after' : 'before')
	return prefer === 'after' ? reassignAfter() ?? reassignBefore() : reassignBefore() ?? reassignAfter()
}

/**
 * 整組重新配發等距的鍵，新的（或搬的）放在 `position`。`fixed` 是內容不合法、不能改寫的兄弟（都有合法的鍵）：留著原本的鍵，其他的夾在它們
 * 之間配發；只改新的那一個所在的一段，和有兄弟沒有鍵的那一段（最後），其他段的順序本來就對。夾不進去（前後兩個不能改寫的同值）時是
 * undefined；放在最後一定做得到，所以內容不合法的鄰居不會讓別的 Feature 建不了、修不好。
 */
function reassignAround(siblings: readonly Readonly<{ id: string; rank: string | undefined }>[], position: number, avoid: string | undefined, fixed: ReadonlySet<string>): Readonly<{ rank: string; changes: readonly Readonly<{ id: string; from: string | undefined; to: string }>[] }> | undefined {
	type Entry = Readonly<{ id: string; rank: string | undefined }> | undefined
	const line: Entry[] = [...siblings.slice(0, position), undefined, ...siblings.slice(position)]
	const changes: { id: string; from: string | undefined; to: string }[] = []
	let rank: string | undefined
	let low: string | undefined
	for (let start = 0; start <= line.length;) {
		const next = line.findIndex((entry, order) => order >= start && entry !== undefined && fixed.has(entry.id))
		const end = next < 0 ? line.length : next
		const high = line[end]?.rank
		const run = line.slice(start, end)
		if (run.some(entry => !entry || !isRank(entry.rank))) {
			const ranks = avoiding(run.includes(undefined) ? avoid : undefined, extra => low === undefined && high === undefined ? evenRanks(run.length + extra) : ranksBetween(low, high, run.length + extra))
			if (!ranks) return undefined
			for (const [order, entry] of run.entries()) {
				if (entry) changes.push({ id: entry.id, from: entry.rank, to: ranks[order]! })
				else rank = ranks[order]!
			}
		}
		low = high
		start = end + 1
	}
	return rank === undefined ? undefined : { rank, changes }
}

/**
 * 重新配發的鍵不要用到 `avoid`（搬移的那條 Rule 原本的鍵）：搬過去的 Rule 拿回自己原本的鍵時，diff 看不出它動了，反而把被改寫的鄰居推定成
 * 重排（`semantic-diff.ts` 的 `reordered`）。多要一個鍵、去掉和 `avoid` 相同的那一個。
 */
function avoiding(avoid: string | undefined, generate: (extra: number) => readonly string[] | undefined): readonly string[] | undefined {
	const exact = generate(0)
	if (!exact || avoid === undefined || !exact.includes(avoid)) return exact
	return generate(1)?.filter(key => key !== avoid)
}

class Batch {
	private readonly resources = new Map<string, Working>()
	/** 這一批 Lifecycle 的建立、整份取代換成的元素格式（以操作的位置為 key）。 */
	private readonly lifecycleInputs = new Map<number, KeyViewConversion>()
	/** 這一批套用之後的 Lifecycle（建立、改寫過的；以 ID 為 key）。 */
	private readonly batchLifecycles = new Map<string, LifecycleElements>()
	/** 磁碟上所有讀得懂的 Rule（包括已軟刪除的），算位置時才讀，一批最多讀一次。 */
	private diskRules: ReadonlyMap<string, StoredResource> | undefined
	/** 磁碟上所有讀得懂的 Feature（{@link featureSiblings}）。 */
	private diskFeatures: ReadonlyMap<string, StoredResource> | undefined
	/** 寫入前的章清單裡的章 ID（{@link chapterIds}）。 */
	private diskChapterIds: ReadonlySet<string> | undefined
	/** 這一批 Rule 的 `expression`（key 檢視），整批套用之後才換成存放的形式（{@link resolveExpressions}）。 */
	private readonly pendingExpressions = new Map<string, { index: number; input: unknown; existing: unknown }>()
	/** 這一批 Rule 的 `decisionTable`（key 檢視），整批套用之後才換成存放的形式（{@link resolveExpressions}）。 */
	private readonly pendingTables = new Map<string, { index: number; input: unknown; existing: unknown }>()
	/**
	 * 這一批 Rule 的 `decisionTableExample`（D440，key 檢視寫規則的 `key` 或 ID）：要等這一批的決策表換成存放的形式（規則 ID 照 `key` 沿用）才解析，
	 * 所以先拿掉、記下來，{@link resolveRuleContent} 再換成規則的 ID、放回去。以 Rule 的 ID 為 key，每次改寫 Rule 時重記。
	 */
	private readonly pendingTableExamples = new Map<string, { index: number; input: unknown }>()
	/**
	 * 這一批 Rule 的錨點用名稱寫的 `predicate`（W-03g1，`anchor-predicate-key-view.ts`）：先換成暫時的 ID 讓內容檢查照常做，整批套用之後才解析成 Predicate 的 ID
	 * （{@link resolveAnchorPredicates}）。以 Rule 的 ID 為 key，每次改寫 Rule 時重記。
	 */
	private readonly pendingAnchorPredicates = new Map<string, readonly Readonly<{ placeholder: string; name: string; path: string }>[]>()
	/**
	 * 這一批 Rule 的錨點的 `assume`（W-03g2，D368；key 檢視，`convertAnchorAssume`）：先換成只引用一個暫時 ID 的 Predicate，讓內容檢查照常做（`assume` 能不能
	 * 寫在這筆錨點上照常檢查），整批套用之後才換成存放的形式、檢查形狀（{@link resolveAnchorAssumes}）。以 Rule 的 ID 為 key，每次改寫 Rule 時重記。
	 */
	private readonly pendingAnchorAssumes = new Map<string, readonly Readonly<{ placeholder: string; input: unknown; path: string }>[]>()
	/**
	 * 錨在操作上的錨點用結果的 `key` 寫的 `outcome`（D489）：先換成暫時的 ID，整批套用之後（`operationId` 解析好了）在那個操作的結果裡找（{@link resolveAnchorOutcomes}）。
	 * 以 Rule 的 ID 為 key，每次改寫 Rule 時重記。
	 */
	private readonly pendingAnchorFields = new Map<string, readonly Readonly<{ placeholder: string; name: string; path: string }>[]>()
	private readonly pendingAnchorOutcomes = new Map<string, readonly Readonly<{ placeholder: string; key: string; path: string }>[]>()
	/**
	 * 這一批名詞用名稱寫的 `definedBy`（D468，`defined-by-key-view.ts`）：公式、Predicate、決策表的輸出可能在同一批才建立，所以先換成指向暫時 ID 的 `definedBy`
	 * 讓內容檢查照常做，整批套用之後才解析（{@link resolveDefinedBy}）。以名詞的 ID 為 key，每次改寫名詞時重記。
	 */
	private readonly pendingDefinedBy = new Map<string, Readonly<{ placeholder: string; input: unknown; path: string }>>()
	/** 名詞的 `loosen` 用 `key` 的路徑寫的欄位（暫時 ID → 寫的路徑和位置，{@link resolveLoosen}）；每次改寫名詞時重記。 */
	private readonly pendingLoosen = new Map<string, ReadonlyMap<string, Readonly<{ name: string; path: string }>>>()
	/** 名詞的 `onlyIf` 用傳輸值寫的值（暫時 ID → 寫的值，{@link resolveNounConditions}）；每次改寫名詞時重記。 */
	private readonly pendingConditions = new Map<string, Readonly<{ written: ReadonlyMap<string, string>; path: string }>>()
	/** 名詞的 `initial`（key 檢視，{@link resolveInitials}）；每次改寫名詞時重記。 */
	private readonly pendingInitials = new Map<string, Readonly<{ index: number; input: unknown }>>()
	/** `onlyIf` 用 `key` 寫的欄位（配發的 ID → 寫的 `key`）：診斷的位置換回作者寫的（{@link writtenPath}）。 */
	private readonly onlyIfKeys = new Map<string, string>()
	/**
	 * 這一批 Scenario 的 `examples`（key 檢視）和步驟（值的佔位可能寫名稱），整批套用之後才換成存放的形式（{@link resolveExpressions}，W-03f）。
	 * `steps` 是這個操作寫的三段步驟（代號已經換好）。
	 */
	private readonly pendingExamples = new Map<string, { index: number; input: unknown; hasExamples: boolean; existing: unknown; steps: Record<string, unknown> }>()

	/**
	 * `aliasOf`：暫時代號配發的 ID → 代號，讓「在建立之前就操作」得到明確的錯誤。`conflicted`：和目標分支衝突中的資源（D230），工具機械地
	 * 改寫（重新配發排序鍵）碰到它們時整批拒絕。
	 */
	constructor(private readonly engine: FileNativePersistence, private readonly generateId: () => string, private readonly aliasOf: ReadonlyMap<string, string>, private readonly conflicted: ReadonlySet<string>, private readonly aliases: ReadonlyMap<string, string> = new Map(), private readonly claims = false) {}

	/** 這一批的章清單（`chapters` 操作，D460）：寫入前的版本和新的內容。 */
	private chapterList: { index: number; base?: StoredDocument; data: JsonObject; expectedRevision?: string } | undefined

	async apply(index: number, operation: SemanticOperation, aliasId: string | undefined): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		switch (operation.op) {
			case 'create': {
				if (operation.place !== undefined && operation.kind !== 'rule' && operation.kind !== 'feature')
					throw invalid('place is only for a new Rule or Feature.', [{ code: 'semantic.invalid_value', path: `${at}/place`, message: `A new ${operation.kind} has no position; place says where a new Rule goes among its Feature's Rules (11 §2), or a new Feature among the Features of its chapter (11 §6, D460).` }])
				const id = aliasId ?? this.generateId()
				if (Object.hasOwn(operation.data, 'id'))
					throw invalid('id cannot be written in a new node.', [{ code: 'semantic.id_assigned_by_caller', path: `${at}/data/id`, message: 'The tool assigns the ID (D134); name the new node with the operation\'s alias instead.' }])
				let options: SemanticPrepareOptions = this.pendingTableOptions(operation.kind, operation.data)
				const data = this.keyViews(index, operation.kind, id, operation.data, undefined)
				if (operation.kind === 'rule' && !Object.hasOwn(operation.data, 'rank')) {
					const parent = operation.data[RULE_PARENT_FIELD]
					// `parent` 寫錯時讓內容檢查報出來（這裡先給一個排序鍵，診斷才不會多一條「rank 是必填」）。
					options = { ...options, rank: isUuidV7(parent) ? await this.rankAt(index, parent, operation.place ?? { last: true }, id, `${at}/place`) : rankBetween(undefined, undefined)! }
				}
				// Feature 的 `rank`（D460）：同一章裡照 `place` 配發（預設最後）；`chapter` 寫錯時讓內容檢查報出來。
				if (operation.kind === 'feature' && !Object.hasOwn(operation.data, 'rank')) {
					const chapter = operation.data[FEATURE_CHAPTER_FIELD]
					options = { rank: chapter === undefined || isUuidV7(chapter) ? await this.featureRankAt(index, chapter as string | undefined, operation.place ?? { last: true }, id, `${at}/place`) : rankBetween(undefined, undefined)! }
				}
				const prepared = this.prepare(index, operation.kind, data, undefined, options, path => `${at}/data${path}`)
				const working: Working = { kind: operation.kind, id, data: prepared.data, deleted: false, touched: [index], implicit: false, explicit: true, lastFull: { index, mapPath: prepared.mapPath } }
				this.resources.set(id, working)
				return { index, op: 'create', kind: operation.kind, id }
			}
			case 'update': {
				const working = this.editable(await this.resolve(operation.id, `${at}/id`), index)
				const data = this.keyViews(index, working.kind, working.id, operation.data, working)
				const options = { ...this.pendingTableOptions(working.kind, operation.data), ...await this.missingFeatureRank(index, working, operation.data) }
				const prepared = this.prepare(index, working.kind, data, working, options, path => `${at}/data${path}`)
				this.commit(working, index, prepared.data, { index, mapPath: prepared.mapPath })
				return { index, op: 'update', kind: working.kind, id: working.id }
			}
			case 'delete':
			case 'restore': {
				const working = await this.resolve(operation.id, `${at}/id`)
				this.lifecycle(working, index, operation.op)
				return { index, op: operation.op, kind: working.kind, id: working.id }
			}
			case 'move':
				return this.move(index, operation)
			case 'relate':
				return this.relate(index, operation)
			case 'chapters':
				return this.chapters(index, operation)
		}
	}

	/**
	 * 整份取代章的清單（11 §6「章」〔共識：D460〕）：既有的章帶 `id`（要是目前清單裡的章，同一個 ID 只能出現一次），新章沒有 `id`、由工具配發
	 * （帶 `alias` 時是那個代號的 ID）。一批只能有一個 `chapters` 操作。拿掉還有 Feature 的章照樣寫入，validate 給 warning（D460 第 (4) 點）。
	 */
	private async chapters(index: number, operation: Extract<SemanticOperation, { op: 'chapters' }>): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		if (!this.engine.hasDocument(CHAPTERS_RESOURCE_KIND))
			throw invalid('This Workspace does not keep a chapter list.', [{ code: 'semantic.invalid_batch', path: at, message: 'The storage of this Workspace has no chapter list (semantic/chapters.json); chapters cannot be written here.' }])
		if (this.chapterList !== undefined)
			throw invalid('A batch has at most one chapters operation.', [{ code: 'semantic.batch_conflicting_operations', path: at, message: `Operation ${this.chapterList.index} already replaces the chapter list; one chapters operation per batch writes the whole list (D460).` }])
		if (!Array.isArray(operation.list))
			throw invalid('chapters needs list.', [{ code: 'semantic.invalid_value', path: `${at}/list`, message: 'list is the whole chapter list in order: [{ id?, alias?, title }] (D460).' }])
		let base: StoredDocument | undefined
		try { base = await this.engine.readDocument(CHAPTERS_RESOURCE_KIND) }
		catch (error) {
			if (error instanceof PersistenceError) throw new SemanticBatchError('semantic.unreadable_resource', `semantic/chapters.json cannot be read (${error.code}); it was changed around the service.`, [])
			throw error
		}
		const current = new Set(chaptersOf(base?.data).map(item => item.id))
		const issues: Diagnostic[] = []
		const seen = new Set<string>()
		const chapters = operation.list.map((item, position) => {
			const path = `${at}/list/${position}`
			if (!isRecord(item)) {
				issues.push({ code: 'semantic.invalid_value', path, message: 'A chapter is { id?, alias?, title }.' })
				return { id: '', title: '' }
			}
			for (const key of Object.keys(item)) {
				if (key !== 'id' && key !== 'alias' && key !== 'title') issues.push({ code: 'semantic.unknown_field', path: jsonPointer(path, key), message: `${key} is not a field of a chapter; write { id?, alias?, title }.` })
			}
			issues.push(...chapterTitleIssues(item.title, `${path}/title`))
			let id: string
			if (item.id !== undefined) {
				if (item.alias !== undefined) issues.push({ code: 'semantic.invalid_value', path: `${path}/alias`, message: 'An existing chapter keeps its id; alias names a new chapter (one without id).' })
				id = String(item.id)
				if (!isUuidV7(item.id) || !current.has(item.id)) issues.push({ code: 'semantic.chapter_not_found', path: `${path}/id`, message: `${String(item.id)} is not a chapter in the current list; leave id out for a new chapter, the tool assigns its ID (D57, D460).` })
			}
			else id = typeof item.alias === 'string' ? this.aliases.get(item.alias) ?? this.generateId() : this.generateId()
			if (seen.has(id)) issues.push({ code: 'semantic.chapter_duplicate', path: `${path}/id`, message: `The chapter ${id} is listed more than once.` })
			seen.add(id)
			return { id, title: item.title as string }
		})
		const data = { chapters } as unknown as JsonObject
		if (issues.length === 0) issues.push(...validateChaptersData(data).map(item => ({ ...item, path: `${at}/list${item.path.slice('/chapters'.length)}` })))
		if (issues.length > 0) throw invalid(`Operation ${index} is refused: the chapter list is not valid. Nothing was written.`, issues)
		this.chapterList = { index, ...(base ? { base } : {}), data, ...(operation.expectedRevision !== undefined ? { expectedRevision: operation.expectedRevision } : {}) }
		return { index, op: 'chapters', kind: CHAPTERS_RESOURCE_KIND, id: CHAPTERS_RESOURCE_KIND }
	}

	/**
	 * 章清單要交給儲存引擎的操作（{@link chapters}）：檔案存在時要帶讀到的 `expectedRevision`（D460 第 (5) 點），內容沒有改變時不寫。
	 */
	planChapters(): BatchOperation | undefined {
		const list = this.chapterList
		if (!list) return undefined
		const path = `/operations/${list.index}/expectedRevision`
		if (list.base && list.expectedRevision === undefined)
			throw new SemanticBatchError('semantic.revision_conflict', 'The batch does not match the revisions it was based on; nothing was written.', [{ code: 'semantic.expected_revision_required', path, message: 'The chapter list exists; pass the revision you read (get_semantic_outline chapters.revision) as expectedRevision.' }])
		if (list.expectedRevision !== undefined && list.expectedRevision !== (list.base?.revision ?? ''))
			throw new SemanticBatchError('semantic.revision_conflict', 'The batch does not match the revisions it was based on; nothing was written.', [{ code: 'semantic.revision_conflict', path, message: list.base ? 'The chapter list changed since it was read; read it again.' : 'There is no chapter list yet; leave expectedRevision out.' }])
		if (list.base && canonicalJsonStringify(list.base.data) === canonicalJsonStringify(list.data)) return undefined
		return { action: 'put', kind: CHAPTERS_RESOURCE_KIND, data: list.data, expectedRevision: list.base?.revision ?? null }
	}

	private async move(index: number, operation: Extract<SemanticOperation, { op: 'move' }>): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		const found = await this.resolve(operation.id, `${at}/id`)
		if (found.kind === 'feature') return this.moveFeature(index, operation, found)
		if (found.kind !== 'rule') throw invalid('Only Rules and Features move.', [{ code: 'semantic.invalid_move', path: `${at}/id`, message: `${operation.id} is a ${found.kind}; move takes a Rule (11 §2) or a Feature (11 §6, D460).` }])
		if (operation.chapter !== undefined) throw invalid('A Rule has no chapter.', [{ code: 'semantic.invalid_move', path: `${at}/chapter`, message: 'chapter moves a Feature into a chapter; a Rule moves with parent and place (11 §2).' }])
		if (operation.parent === undefined && operation.place === undefined)
			throw invalid('move needs parent or place.', [{ code: 'semantic.required', path: at, message: 'Name the Feature to move the Rule into (parent), the place among its Rules (place), or both.' }])
		const working = this.editable(found, index)
		const current = working.data[RULE_PARENT_FIELD]
		const parent = operation.parent ?? (typeof current === 'string' ? current : undefined)
		if (parent === undefined || !isUuidV7(parent))
			throw invalid('The Rule has no valid parent to place it in.', [{ code: 'semantic.invalid_id', path: `${at}/parent`, message: `${String(parent)} is not the internal ID of a Feature; give parent (D57, D321).` }])
		const result: SemanticOperationResult = { index, op: 'move', kind: 'rule', id: working.id }
		// 只給 `parent` 而且就是目前的 Feature：位置不變。
		if (operation.place === undefined && parent === current) return result
		const rank = await this.rankAt(index, parent, operation.place ?? { last: true }, working.id, `${at}/place`)
		const prepared = this.prepare(index, 'rule', working.data, working, { parent, rank }, () => at)
		this.commit(working, index, prepared.data, undefined)
		return result
	}

	/**
	 * Feature 的搬移（11 §6「章」〔共識：D460〕）：換 `chapter`（`null` 是搬到「未分章」）、換同一章裡的位置（`place`），或兩者都換；ID 不變，
	 * 只寫這個 Feature 的檔案（鄰居同值時照 Rule 的規則重新配發）。換 `chapter` 沒有給 `place` 時放在最後；只給 `chapter` 而且就是目前的章時不動。
	 */
	private async moveFeature(index: number, operation: Extract<SemanticOperation, { op: 'move' }>, found: Working): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		if (operation.parent !== undefined) throw invalid('A Feature has no parent.', [{ code: 'semantic.invalid_move', path: `${at}/parent`, message: 'parent moves a Rule into a Feature; a Feature moves with chapter and place (11 §6, D460).' }])
		if (operation.chapter === undefined && operation.place === undefined)
			throw invalid('move needs chapter or place.', [{ code: 'semantic.required', path: at, message: 'Name the chapter to move the Feature into (chapter, or null for Ungrouped), the place among the Features of its chapter (place), or both.' }])
		if (operation.chapter !== undefined && operation.chapter !== null && !isUuidV7(operation.chapter))
			throw invalid('chapter is a chapter ID.', [{ code: 'semantic.invalid_id', path: `${at}/chapter`, message: `${String(operation.chapter)} is not the ID of a chapter or a tmp: alias of a new chapter in this batch; null moves the Feature to Ungrouped (D460).` }])
		const working = this.editable(found, index)
		const currentValue = working.data[FEATURE_CHAPTER_FIELD]
		const current = typeof currentValue === 'string' ? currentValue : undefined
		const chapter = operation.chapter === undefined ? current : operation.chapter ?? undefined
		const result: SemanticOperationResult = { index, op: 'move', kind: 'feature', id: working.id }
		if (operation.place === undefined && chapter === current) return result
		const rank = await this.featureRankAt(index, chapter, operation.place ?? { last: true }, working.id, `${at}/place`)
		const prepared = this.prepare(index, 'feature', working.data, working, { chapter: chapter ?? null, rank }, () => at)
		this.commit(working, index, prepared.data, undefined)
		return result
	}

	private async relate(index: number, operation: Extract<SemanticOperation, { op: 'relate' }>): Promise<SemanticOperationResult> {
		const at = `/operations/${index}`
		const working = await this.resolve(operation.id, `${at}/id`)
		const kind = working.kind
		const expected: Readonly<Partial<Record<SemanticBatchKind, SemanticRelation>>> = { story: 'motivates', scenario: 'demonstrates', rule: 'constrains' }
		// `derivedFrom`（P1-09）：每種語意節點（包括名詞）和 Lifecycle 都有（11 §7.3〔推得：D250〕、11 §2〔推得：D95、D321〕）。Lifecycle 只有這一種關係。
		const derivedFrom = operation.relation === DERIVED_FROM_FIELD
		if (!derivedFrom && expected[kind] !== operation.relation)
			throw invalid(`A ${kind} has no ${operation.relation}.`, [{ code: 'semantic.invalid_relation', path: `${at}/relation`, message: expected[kind] ? `A ${kind} has ${expected[kind]} and derivedFrom, not ${operation.relation} (11 §2).` : kind === LIFECYCLE_RESOURCE_KIND ? `A lifecycle has only derivedFrom, not ${operation.relation} (11 §7.3).` : `A ${kind} has only derivedFrom, not ${operation.relation} (11 §2).` }])
		if ((operation.add ?? []).length === 0 && (operation.remove ?? []).length === 0)
			throw invalid('relate needs add or remove.', [{ code: 'semantic.required', path: at, message: 'Name the targets to add or remove.' }])
		this.editable(working, index)
		const holder = working.data as Readonly<Record<string, unknown>>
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
		const input: Record<string, unknown> = { ...working.data, [operation.relation]: next }
		// 選填的 `derivedFrom`、Rule 的 `constrains` 拿掉最後一個目標時整個欄位拿掉（有寫就至少一個，`schema.ts`）。
		if ((derivedFrom || kind === 'rule') && next.length === 0) delete input[operation.relation]
		const prepared = this.prepare(index, kind, input, working, {}, () => at)
		this.commit(working, index, prepared.data, undefined)
		return { index, op: 'relate', kind, id: working.id }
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
			const given = expected[working.id] ?? (working.implicit && !working.explicit && !isConflicted ? base.revision : undefined)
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
				: { action: 'update', kind: working.kind, id: working.id, expectedRevision: base.revision, data: working.data }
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
			if (!current) issues.push({ code: 'semantic.node_not_found', path: jsonPointer('/expectedRevisions', id), message: `${id} is not a Story, Feature, Rule, Scenario, noun or Lifecycle in this change set; expectedRevisions is keyed by resource ID.` })
			else if (current.revision !== revision) issues.push({ code: 'semantic.revision_conflict', path: jsonPointer('/expectedRevisions', id), message: `${id} changed since it was read; read it again.` })
		}
		if (issues.length > 0) {
			const code = issues.some(item => item.code === 'semantic.node_not_found' || item.code === 'semantic.invalid_value') ? 'semantic.invalid_batch' : 'semantic.revision_conflict'
			throw new SemanticBatchError(code, 'The batch does not match the revisions it was based on; nothing was written.', issues)
		}
		return writes
	}

	/** 交給儲存引擎一次寫入；內容檢查的錯誤換回請求的位置。 */
	async write(writes: readonly Readonly<{ working: Working; operation: BatchOperation }>[], chapters?: BatchOperation): Promise<SemanticBatchResult['resources']> {
		if (writes.length === 0 && chapters === undefined) return []
		const operations = [...writes.map(write => write.operation), ...(chapters ? [chapters] : [])]
		let result: Awaited<ReturnType<FileNativePersistence['writeBatch']>>
		try {
			result = await this.engine.writeBatch(operations)
		}
		catch (error) {
			if (!(error instanceof SemanticValidationError)) throw error
			const working = error.resource && this.resources.get(error.resource.id)
			const last = working?.touched.at(-1)
			// Lifecycle 的內容檢查寫的是檔案裡的元素 ID 位置：回應裡換成 key 檢視的名稱位置（D353）。
			const place = working?.kind === LIFECYCLE_RESOURCE_KIND && validateLifecycleElements(working.data).length === 0 ? lifecycleKeyViewPath(working.data as unknown as LifecycleElements) : undefined
			const named = (text: string) => place ? text.replaceAll(/\/machines\/[^\s,;)."]+/gu, pointer => place(pointer)) : text
			const diagnostics = error.diagnostics.map((item) => {
				if (!working || last === undefined) return item
				if (working.lastFull) return { ...item, path: `/operations/${working.lastFull.index}/data${working.lastFull.mapPath(item.path)}`, message: named(item.message) }
				// 最後一次改到它的不是整份取代（例如 `relate`）：位置指向那個操作，訊息帶上資源裡的位置。
				return { ...item, path: `/operations/${last}`, message: `${named(item.message)} (${working.kind} ${working.id} at ${(place ? place(item.path) : item.path) || '/'})` }
			})
			throw new SemanticBatchError('semantic.invalid_node', `${named(error.message)} Nothing was written.`, diagnostics)
		}
		if (!result.ok) {
			throw new SemanticBatchError('semantic.revision_conflict', 'A resource changed while the batch was being written; nothing was written. Read it again.', result.conflicts.map(conflict => ({ code: 'semantic.revision_conflict', path: jsonPointer('/expectedRevisions', conflict.id), message: `${conflict.id} changed while the batch was being written; read it again.` })))
		}
		return result.results.map((item, index) => ({ kind: item.kind as SemanticStoredKind, id: item.id, action: operations[index]!.action, revision: item.revision }))
	}

	/**
	 * 字串裡用名詞 `key` 寫的引用（F-03，見檔頭「片段陣列的字串寫法」）：整批套用之後，在變更集的名稱表上疊上這一批改到的名詞，只解析
	 * 沒有刪除的名詞（D341）；找不到、同名的超過一個或不是名詞時整批拒絕。解析到的 ID 換掉套用期間的暫時 ID。
	 */
	async resolveKeys(keys: ReadonlyMap<string, KeyReference>): Promise<void> {
		if (keys.size === 0) return
		const disk = await this.engine.withReadLock(() => nameTableOf(this.engine.lookupUnlocked()))
		const table = overlayNameTable(disk, await this.nameOverlay())
		// 讀不懂的名詞檔（只有繞過服務才會有）可能用了同一個名稱：解析到另一個名詞就是默默挑了一個，所以這時整批拒絕，列出那些檔案。
		if (table.unreadable.length > 0) {
			const files = table.unreadable.map(item => `${SEMANTIC_DIRECTORIES[item.kind as SemanticResourceKind] ?? item.kind}/${item.id}.json`)
			throw invalid('A reference names a noun key, but some noun files cannot be read; nothing was written.', [...keys.values()].flatMap(entry => [
				...[...entry.paths, ...entry.whenPaths].map(path => ({ code: 'semantic.unreadable_resource', path, message: `{{ref:${entry.key}}} cannot be resolved for sure: ${files.length} noun file(s) cannot be read and might use the same name (${files.join(', ')}); they were changed outside specdesk. Fix those files, or refer by internal ID ({{ref:<id>}}).` })),
				...entry.setPaths.map(path => ({ code: 'semantic.unreadable_resource', path, message: `of: ${JSON.stringify(entry.key)} cannot be resolved for sure: ${files.length} noun file(s) cannot be read and might use the same name (${files.join(', ')}); they were changed outside specdesk. Fix those files, or write the enum noun's internal ID.` })),
				...entry.refPaths.map(path => ({ code: 'semantic.unreadable_resource', path, message: `list: ${JSON.stringify(entry.key)} cannot be resolved for sure: ${files.length} noun file(s) cannot be read and might use the same name (${files.join(', ')}); they were changed outside specdesk. Fix those files, or write the list noun's internal ID.` })),
				...entry.fieldPaths.map(path => ({ code: 'semantic.unreadable_resource', path, message: `noun: ${JSON.stringify(entry.key)} cannot be resolved for sure: ${files.length} noun file(s) cannot be read and might use the same name (${files.join(', ')}); they were changed outside specdesk. Fix those files, or write the list noun's internal ID.` })),
			]))
		}
		const issues: Diagnostic[] = []
		const ids = new Map<string, string>()
		for (const entry of keys.values()) {
			const found = resolveIn(table, entry.key)
			// 錨點的 `operationId`（D463）要對到操作；`when` 步驟的引用（D490 (1)）可以是名詞或操作；其他位置要對到名詞。同一個名稱只對到一個定義，所以要名詞和要
			// 操作的位置不會同時成立。
			const nounOnly = entry.paths.length + entry.setPaths.length + entry.refPaths.length + entry.fieldPaths.length + entry.nounPaths.length > 0
			if (found.status === 'found' && (found.kind === 'noun' ? entry.operationPaths.length === 0 : found.kind === 'operation' && !nounOnly)) {
				ids.set(entry.placeholder, found.id)
				continue
			}
			const nounPlace = (path: string) => path.endsWith('/per/nounId') ? 'per.nounId names the noun whose value says which subject it is (17 §1.1)' : path.endsWith('/nounId') ? 'a shape anchor names the noun whose fields it is about (11 §7.3)' : /\/returns\/\d+$/u.test(path) ? 'an outcome\'s returns name nouns (11 §2)' : /\/choices\/\d+(?:\/noun)?$/u.test(path) ? 'an outcome\'s choices name nouns: [{ noun: <key> }] (11 §2, D524)' : 'an operation\'s params and changes name nouns (11 §2, D463)'
			for (const path of entry.nounPaths) {
				if (found.status === 'ambiguous') issues.push({ code: 'semantic.ref_key_ambiguous', path, message: `${JSON.stringify(entry.key)} names more than one live noun (${found.matches.map(item => `${item.id} (${item.key})`).join(', ')}); names are unique ignoring case (D324, D341). Write the noun's internal ID, or rename all but one first.` })
				else if (found.status === 'found') issues.push({ code: 'semantic.ref_key_unresolved', path, message: `${JSON.stringify(entry.key)} names the ${found.kind} ${found.id}; ${nounPlace(path)}.` })
				else issues.push({ code: 'semantic.ref_key_unresolved', path, message: `${JSON.stringify(entry.key)} is not the key of a live noun in this change set after this batch; ${nounPlace(path)}.${found.deleted.length > 0 ? ` A deleted noun holds no name (D341): ${found.deleted.map(item => `${item.id} (${item.key})`).join(', ')} ${found.deleted.length === 1 ? 'is' : 'are'} deleted; restore it, or write its internal ID.` : ' Create the noun (in this batch or before), or check the spelling (keys are camelCase, compared ignoring case).'}` })
			}
			for (const path of entry.operationPaths) {
				if (found.status === 'ambiguous') issues.push({ code: 'semantic.ref_key_ambiguous', path, message: `operationId: ${JSON.stringify(entry.key)} names more than one live definition (${found.matches.map(item => `${item.id} (${item.key})`).join(', ')}); names are unique ignoring case (D324, D341). Write the operation's internal ID, or rename all but one first.` })
				else if (found.status === 'found' && found.kind !== 'operation') issues.push({ code: 'semantic.ref_key_unresolved', path, message: `operationId: ${JSON.stringify(entry.key)} names the ${found.kind} ${found.id}; operationId names an operation (11 §7.3, D463).` })
				else if (found.status === 'found') issues.push({ code: 'semantic.ref_key_unresolved', path, message: `operationId: ${JSON.stringify(entry.key)} names an operation, but the same name is also written where a noun is expected in this batch; write internal IDs there.` })
				else issues.push({ code: 'semantic.ref_key_unresolved', path, message: `operationId: ${JSON.stringify(entry.key)} is not the key of a live operation in this change set after this batch.${found.deleted.length > 0 ? ` A deleted operation holds no name (D341): ${found.deleted.map(item => `${item.id} (${item.key})`).join(', ')} ${found.deleted.length === 1 ? 'is' : 'are'} deleted; restore it, or write its internal ID.` : ' Create the operation (in this batch or before), or check the spelling (keys are camelCase, compared ignoring case).'}` })
			}
			for (const path of entry.whenPaths) {
				if (found.status === 'ambiguous') issues.push({ code: 'semantic.ref_key_ambiguous', path, message: `{{ref:${entry.key}}} names more than one live definition (${found.matches.map(item => `${item.id} (${item.key})`).join(', ')}); names are unique ignoring case and validate reports this as an error (D324, D341). Refer by internal ID ({{ref:<id>}}), or rename all but one first.` })
				else if (found.status === 'found' && (found.kind === 'noun' || found.kind === 'operation')) issues.push({ code: 'semantic.ref_key_unresolved', path, message: `{{ref:${entry.key}}} names the ${found.kind} ${found.id}, but the same name is also written where ${found.kind === 'noun' ? 'an operation' : 'a noun'} is expected in this batch; write internal IDs there.` })
				else if (found.status === 'found') issues.push({ code: 'semantic.ref_key_unresolved', path, message: `{{ref:${entry.key}}} names the ${found.kind} ${found.id}; a reference by name in a when step names a noun or the operation under test (11 §2, D490).` })
				else issues.push({ code: 'semantic.ref_key_unresolved', path, message: `{{ref:${entry.key}}} is not the key of a live noun or operation in this change set after this batch.${found.deleted.length > 0 ? ` A deleted definition holds no name (D341): ${found.deleted.map(item => `${item.id} (${item.key})`).join(', ')} ${found.deleted.length === 1 ? 'is' : 'are'} deleted; restore it, or refer to it by internal ID.` : ' Create it (in this batch or before), or check the spelling (keys are camelCase, compared ignoring case).'}` })
			}
			for (const path of entry.paths) {
				if (found.status === 'ambiguous') issues.push({ code: 'semantic.ref_key_ambiguous', path, message: `{{ref:${entry.key}}} names more than one live noun (${found.matches.map(item => `${item.id} (${item.key})`).join(', ')}); names are unique ignoring case and validate reports this as an error (D324, D341). Refer by internal ID ({{ref:<id>}}), or rename all but one first.` })
				else if (found.status === 'found') issues.push({ code: 'semantic.ref_key_unresolved', path, message: `{{ref:${entry.key}}} names the ${found.kind} ${found.id}; a reference by name in text names a noun.${found.kind === 'operation' ? ' Only a when step of a Scenario names the operation under test (11 §2, D490).' : ' Refer to the Rule that defines it instead (21 §2).'}` })
				else issues.push({ code: 'semantic.ref_key_unresolved', path, message: `{{ref:${entry.key}}} is not the key of a live noun in this change set after this batch.${found.deleted.length > 0 ? ` A deleted noun holds no name (D341): ${found.deleted.map(item => `${item.id} (${item.key})`).join(', ')} ${found.deleted.length === 1 ? 'is' : 'are'} deleted; restore it, or refer to it by internal ID.` : ' Create the noun (in this batch or before), or check the spelling (keys are camelCase, compared ignoring case).'}` })
			}
			for (const path of entry.refPaths) {
				if (found.status === 'ambiguous') issues.push({ code: 'semantic.ref_key_ambiguous', path, message: `list: ${JSON.stringify(entry.key)} names more than one live noun (${found.matches.map(item => `${item.id} (${item.key})`).join(', ')}); names are unique ignoring case (D324, D341). Write the list noun's internal ID, or rename all but one first.` })
				else if (found.status === 'found') issues.push({ code: 'semantic.ref_key_unresolved', path, message: `list: ${JSON.stringify(entry.key)} names the ${found.kind} ${found.id}; a ref points to a list noun with an identity (11 §2, D467).` })
				else issues.push({ code: 'semantic.ref_key_unresolved', path, message: `list: ${JSON.stringify(entry.key)} is not the key of a live noun in this change set after this batch; a ref points to a list noun with an identity (11 §2, D467).${found.deleted.length > 0 ? ` A deleted noun holds no name (D341): ${found.deleted.map(item => `${item.id} (${item.key})`).join(', ')} ${found.deleted.length === 1 ? 'is' : 'are'} deleted; restore it, or write its internal ID.` : ' Create the list noun (in this batch or before), or check the spelling (keys are camelCase, compared ignoring case).'}` })
			}
			for (const path of entry.fieldPaths) {
				if (found.status === 'ambiguous') issues.push({ code: 'semantic.ref_key_ambiguous', path, message: `noun: ${JSON.stringify(entry.key)} names more than one live noun (${found.matches.map(item => `${item.id} (${item.key})`).join(', ')}); names are unique ignoring case (D324, D341). Write the noun's internal ID, or rename all but one first.` })
				else if (found.status === 'found') issues.push({ code: 'semantic.ref_key_unresolved', path, message: `noun: ${JSON.stringify(entry.key)} names the ${found.kind} ${found.id}; a field takes the type of a noun (11 §2, D498, D508).` })
				else issues.push({ code: 'semantic.ref_key_unresolved', path, message: `noun: ${JSON.stringify(entry.key)} is not the key of a live noun in this change set after this batch; a field takes the type of a noun (11 §2, D498, D508).${found.deleted.length > 0 ? ` A deleted noun holds no name (D341): ${found.deleted.map(item => `${item.id} (${item.key})`).join(', ')} ${found.deleted.length === 1 ? 'is' : 'are'} deleted; restore it, or write its internal ID.` : ' Create the noun (in this batch or before), or check the spelling (keys are camelCase, compared ignoring case).'}` })
			}
			for (const path of entry.setPaths) {
				if (found.status === 'ambiguous') issues.push({ code: 'semantic.ref_key_ambiguous', path, message: `of: ${JSON.stringify(entry.key)} names more than one live noun (${found.matches.map(item => `${item.id} (${item.key})`).join(', ')}); names are unique ignoring case (D324, D341). Write the enum noun's internal ID, or rename all but one first.` })
				else if (found.status === 'found') issues.push({ code: 'semantic.ref_key_unresolved', path, message: `of: ${JSON.stringify(entry.key)} names the ${found.kind} ${found.id}; a set is made of the values of an enum noun (11 §2, D466).` })
				else issues.push({ code: 'semantic.ref_key_unresolved', path, message: `of: ${JSON.stringify(entry.key)} is not the key of a live noun in this change set after this batch; a set is made of the values of an enum noun (11 §2, D466).${found.deleted.length > 0 ? ` A deleted noun holds no name (D341): ${found.deleted.map(item => `${item.id} (${item.key})`).join(', ')} ${found.deleted.length === 1 ? 'is' : 'are'} deleted; restore it, or write its internal ID.` : ' Create the enum noun (in this batch or before), or check the spelling (keys are camelCase, compared ignoring case).'}` })
			}
		}
		if (issues.length > 0) throw invalid('A reference names a noun key that does not resolve; nothing was written.', issues)
		const swap = (fragment: unknown) => isRecord(fragment) && typeof fragment.ref === 'string' && ids.has(fragment.ref) ? { ref: ids.get(fragment.ref)! } : fragment
		const placeholders = (value: unknown) => Array.isArray(value) && value.some(fragment => swap(fragment) !== fragment)
		// 名詞型別裡集合的 `of`（D466）和 ref 的 `list`（D467）。
		const swapOf = (type: unknown): unknown => {
			if (!isRecord(type)) return type
			if (type.type === 'set') return typeof type.of === 'string' ? ids.has(type.of) ? { ...type, of: ids.get(type.of)! } : type : { ...type, of: swapOf(type.of) }
			if (type.type === 'ref' && typeof type.list === 'string' && ids.has(type.list)) return { ...type, list: ids.get(type.list)! }
			if (Object.hasOwn(type, 'noun') && typeof type.noun === 'string' && ids.has(type.noun)) return { ...type, noun: ids.get(type.noun)! }
			if ((type.type === 'list' || type.type === 'record') && Array.isArray(type.fields)) return { ...type, fields: type.fields.map(field => isRecord(field) && isRecord(field.type) ? { ...field, type: swapOf(field.type) } : field) }
			return type
		}
		// 操作的 `params`、`changes`、`returns`、`choices`（D463）和錨點的 `operationId`。
		const swapId = (value: unknown) => typeof value === 'string' && ids.has(value) ? ids.get(value)! : value
		for (const working of this.resources.values()) {
			if (working.kind === 'operation') {
				const data: Record<string, unknown> = { ...working.data }
				if (Array.isArray(data.params)) data.params = data.params.map(swapId)
				if (Array.isArray(data.outcomes)) data.outcomes = data.outcomes.map(outcome => isRecord(outcome) ? { ...outcome, ...(Array.isArray(outcome.changes) ? { changes: outcome.changes.map(swapId) } : {}), ...(Array.isArray(outcome.returns) ? { returns: outcome.returns.map(swapId) } : {}), ...(Array.isArray(outcome.choices) ? { choices: outcome.choices.map(choice => isRecord(choice) ? { ...choice, noun: swapId(choice.noun) } : choice) } : {}) } : outcome)
				working.data = data as JsonObject
			}
			for (const field of ['operationId', 'nounId']) {
				const named = (anchor: unknown): anchor is JsonObject => isRecord(anchor) && typeof anchor[field] === 'string' && ids.has(anchor[field])
				if (working.kind === 'rule' && Array.isArray(working.data.anchors) && working.data.anchors.some(named))
					working.data = { ...working.data, anchors: working.data.anchors.map(anchor => named(anchor) ? { ...anchor, [field]: ids.get(anchor[field] as string)! } : anchor) }
			}
		}
		for (const working of this.resources.values()) {
			if (isRecord(working.data.per) && ids.has(working.data.per.nounId as string)) working.data = { ...working.data, per: { ...working.data.per, nounId: ids.get(working.data.per.nounId as string)! } }
			if (working.kind === 'noun' && isRecord(working.data.type) && typeReferences(working.data.type).some(reference => ids.has(reference.target))) working.data = { ...working.data, type: swapOf(working.data.type) as JsonObject }
			if (working.kind === LIFECYCLE_RESOURCE_KIND) continue
			const kind = working.kind
			if (!fragmentSlots(kind, working.data).some(slot => placeholders(slot.value))) continue
			working.data = mapFragmentSlots(kind, working.data, value => placeholders(value) ? (value as unknown[]).map(swap) : value) as JsonObject
		}
		// 還沒換成存放形式的運算式裡，效果的 `operationId`（D535）。
		for (const item of this.pendingExpressions.values()) {
			if (isRecord(item.input) && Array.isArray(item.input.effects)) item.input = { ...item.input, effects: item.input.effects.map(effect => isRecord(effect) && Object.hasOwn(effect, 'operationId') ? { ...effect, operationId: swapId(effect.operationId) } : effect) }
		}
		// 還沒換成存放形式的決策表（W-03e）的理由。
		for (const item of this.pendingTables.values()) item.input = mapDecisionTableWhy(item.input, value => placeholders(value) ? (value as unknown[]).map(swap) : value)
		// 還沒放回去的 Scenario 步驟（W-03f）。
		for (const item of this.pendingExamples.values()) {
			for (const [section, list] of Object.entries(item.steps)) {
				if (Array.isArray(list)) item.steps[section] = list.map(step => isRecord(step) && placeholders(step.text) ? { ...step, text: (step.text as unknown[]).map(swap) } : step)
			}
		}
	}

	/**
	 * 疊在名稱表上的這一批的資源（{@link resolveKeys}）：定義名稱的資源（名詞、Rule），`deleted` 是實際上已刪除（Rule 所屬的 Feature 已軟刪除
	 * 也算，Feature 是這一批的版本優先，和寫入檢查、validate 相同，D341）。這一批改了刪除狀態的 Feature，它底下沒有在這一批裡的 Rule 也疊上。
	 */
	private async nameOverlay(): Promise<readonly Readonly<{ kind: string; id: string; data: unknown; deleted: boolean }>[]> {
		const featureDeleted = async (id: unknown): Promise<boolean> => {
			if (typeof id !== 'string' || !isUuidV7(id)) return false
			const working = this.resources.get(id)
			if (working) return working.kind === 'feature' && working.deleted
			try { return (await this.engine.collection('feature').read(id))?.deleted === true }
			catch (error) {
				if (error instanceof PersistenceError) return false
				throw error
			}
		}
		const overlay: { kind: string; id: string; data: unknown; deleted: boolean }[] = []
		for (const working of this.resources.values()) {
			if (!NAME_SOURCE_KINDS.includes(working.kind)) continue
			overlay.push({ kind: working.kind, id: working.id, data: working.data, deleted: working.deleted || (working.kind === 'rule' && await featureDeleted(working.data[RULE_PARENT_FIELD])) })
		}
		const changedFeatures = [...this.resources.values()].filter(working => working.kind === 'feature' && working.lifecycle !== undefined)
		if (changedFeatures.length > 0) {
			this.diskRules ??= await this.readDiskRules()
			for (const [id, stored] of this.diskRules) {
				if (this.resources.has(id)) continue
				const parent = stored.data[RULE_PARENT_FIELD]
				if (!changedFeatures.some(feature => feature.id === parent)) continue
				overlay.push({ kind: 'rule', id, data: stored.data, deleted: stored.deleted || await featureDeleted(parent) })
			}
		}
		return overlay
	}

	/**
	 * 這一批的 Lifecycle 的建立和整份取代，依序把 key 檢視換成元素格式（見檔頭「先換 Lifecycle，再換引用」）。整份取代照這一批裡前一個版本、
	 * 沒有就照磁碟上的版本對應元素 ID（D342）；磁碟上的內容不合法（繞過服務的修改）時沒有可以對應的元素，全部是新元素。key 檢視不合法時
	 * 整批拒絕（`semantic.invalid_node`，位置是請求裡的位置）。
	 */
	async prepareLifecycles(operations: readonly SemanticOperation[], assigned: ReadonlyMap<number, string>): Promise<void> {
		for (const [index, operation] of operations.entries()) {
			let existing: LifecycleElements | undefined
			let target: string | undefined
			if (operation.op === 'create' && operation.kind === LIFECYCLE_RESOURCE_KIND) target = assigned.get(index)
			else if (operation.op === 'update' && typeof operation.id === 'string' && isUuidV7(operation.id)) {
				target = operation.id
				if (this.batchLifecycles.has(target)) existing = this.batchLifecycles.get(target)
				else {
					const working = await this.loadResource(target)
					if (working?.kind !== LIFECYCLE_RESOURCE_KIND) continue
					existing = lifecycleModelOf(working.data)?.doc
				}
			}
			else continue
			let conversion: KeyViewConversion
			try { conversion = lifecycleFromKeyView(operation.data, existing, this.generateId) }
			catch (error) {
				if (!(error instanceof SemanticValidationError)) throw error
				throw new SemanticBatchError('semantic.invalid_node', `Operation ${index} is refused: ${error.message} Nothing was written.`, error.diagnostics.map(item => ({ ...item, path: `/operations/${index}/data${item.path}` })))
			}
			this.lifecycleInputs.set(index, conversion)
			if (target !== undefined) this.batchLifecycles.set(target, conversion.data)
		}
	}

	/**
	 * Rule、Scenario 的建立和整份取代裡，寫成 `key` 的 Lifecycle 引用換成元素 ID（見檔頭）：Lifecycle 是這一批套用之後的版本，沒有改到的
	 * 讀磁碟上的。解析不到時整批拒絕。
	 */
	async resolveLifecycleRefs(operations: readonly SemanticOperation[], assigned: ReadonlyMap<number, string>): Promise<readonly SemanticOperation[]> {
		const issues: Diagnostic[] = []
		const createdKinds = new Map<string, SemanticBatchKind>()
		for (const [index, operation] of operations.entries()) {
			const id = assigned.get(index)
			if (operation.op === 'create' && id !== undefined) createdKinds.set(id, operation.kind)
		}
		const models = new Map<string, LifecycleModel | undefined>()
		const lifecycleOf = async (id: string): Promise<LifecycleModel | undefined> => {
			if (!models.has(id)) {
				const doc = this.batchLifecycles.get(id)
				let model: LifecycleModel | undefined
				if (doc) model = lifecycleModelOf(doc)
				else if (!createdKinds.has(id)) {
					const working = await this.loadResource(id).catch((error: unknown) => {
						if (error instanceof SemanticBatchError && error.code === 'semantic.unreadable_resource') return undefined
						throw error
					})
					model = working?.kind === LIFECYCLE_RESOURCE_KIND ? lifecycleModelOf(working.data) : undefined
				}
				models.set(id, model)
			}
			return models.get(id)
		}
		const result: SemanticOperation[] = []
		for (const [index, operation] of operations.entries()) {
			if (operation.op !== 'create' && operation.op !== 'update') {
				result.push(operation)
				continue
			}
			let kind: SemanticBatchKind | undefined
			if (operation.op === 'create') kind = operation.kind
			else if (typeof operation.id === 'string' && isUuidV7(operation.id)) kind = createdKinds.get(operation.id) ?? (await this.loadResource(operation.id))?.kind
			if (kind !== 'rule' && kind !== 'scenario' && kind !== 'operation') {
				result.push(operation)
				continue
			}
			const data = await resolveLifecycleRefsInput(kind, operation.data, `/operations/${index}/data`, lifecycleOf, issues)
			result.push({ ...operation, data })
		}
		if (issues.length > 0) throw invalid('A Lifecycle reference written as a key does not resolve; nothing was written.', issues)
		return result
	}

	/**
	 * 名詞的 `type`、Rule 的 `expression` 的 key 檢視（W-03d，11 §2「MCP 的 key 檢視」〔推得：D323、D324、D342、D358、D367〕）：
	 * - 名詞的 `type` 在這裡就換成存放的形式（`noun-type.ts`）：元素照 `id`、同 `key`、同 `value` 對應目前的版本（這一批前面的版本或磁碟上的
	 *   版本），`unit` 的字串和物件換成正規的物件。
	 * - Rule 的 `expression` 引用寫名稱，要等整批套用之後才解析（和 `{{ref:<key>}}` 相同）：這裡先拿掉、記下來，`prepare` 檢查其他欄位，
	 *   {@link resolveExpressions} 再換成存放的形式、放回去、檢查整份內容。
	 */
	private keyViews(index: number, kind: SemanticBatchKind, id: string, input: Data, working: Working | undefined): Data {
		if (kind === 'scenario') return this.scenarioKeyViews(index, id, input, working)
		if (kind === 'noun') return this.nounKeyViews(index, id, input, working)
		if (kind === 'operation') return this.operationKeyViews(index, input, working)
		if (kind !== 'rule') return input
		if (!isRecord(input)) {
			this.pendingExpressions.delete(id)
			this.pendingTables.delete(id)
			this.pendingTableExamples.delete(id)
			this.pendingAnchorPredicates.delete(id)
			this.pendingAnchorAssumes.delete(id)
			return input
		}
		const { expression, decisionTable, [RULE_DECISION_TABLE_EXAMPLE_FIELD]: example, ...rest } = this.anchorPredicateNames(index, id, input)
		if (Object.hasOwn(input, 'expression')) this.pendingExpressions.set(id, { index, input: expression, existing: this.pendingExpressions.get(id)?.existing ?? working?.data.expression })
		else this.pendingExpressions.delete(id)
		// 決策表的 key 檢視（W-03e，`decision-table-key-view.ts`）：欄的名稱、enum 的傳輸值和公式、Predicate 一樣等整批套用之後才解析。
		if (Object.hasOwn(input, 'decisionTable')) this.pendingTables.set(id, { index, input: decisionTable, existing: this.pendingTables.get(id)?.existing ?? working?.data.decisionTable })
		else this.pendingTables.delete(id)
		// 決策表的例子（D440）寫規則的 `key` 或 ID，等這一批的決策表換好才解析。
		if (Object.hasOwn(input, RULE_DECISION_TABLE_EXAMPLE_FIELD)) this.pendingTableExamples.set(id, { index, input: example })
		else this.pendingTableExamples.delete(id)
		return rest
	}

	/**
	 * 寫入的 Rule 帶了決策表時（{@link keyViews} 先拿掉、整批套用之後才換）：先檢查其他欄位的時候照寫的表告訴錨點的檢查，表有沒有結果的輸出（D489 (1)）。
	 */
	private pendingTableOptions(kind: string, input: unknown): SemanticPrepareOptions {
		return kind === 'rule' && isRecord(input) && Object.hasOwn(input, 'decisionTable') ? { decidesOutcome: tableDecidesOutcome(input) } : {}
	}

	/** 這一批明寫了操作原本沒有的結果 ID（{@link checkBatchElementIds} 才要和整個 Workspace 對照）。 */
	private writtenOutcomeIds = false

	/** 操作的結果 ID（照 `id` 或同 `key` 沿用）和 `whenUnavailable`、`whenExists`（結果的 `key` 換成 ID，D463、D489、D557）；名詞的名稱在整批套用之後換（{@link resolveKeys}）。 */
	private operationKeyViews(index: number, input: Data, working: Working | undefined): Data {
		if (!isRecord(input)) return input
		const held = new Set(operationOutcomes(working?.base?.data).map(outcome => outcome.id))
		if (Array.isArray(input.outcomes) && input.outcomes.some(outcome => isRecord(outcome) && typeof outcome.id === 'string' && !held.has(outcome.id))) this.writtenOutcomeIds = true
		const converted = operationFromKeyView(input, working?.data, this.generateId)
		if (converted.issues.length > 0) throw new SemanticBatchError('semantic.invalid_node', `Operation ${index} is refused: an outcome reference of the operation does not resolve. Nothing was written.`, converted.issues.map(item => ({ ...item, path: `/operations/${index}/data${item.path}` })))
		return converted.data as Data
	}

	/** 名詞的 `type`（換成存放的形式）和用名稱寫的 `definedBy`（換成暫時 ID，整批套用之後解析，D468）。 */
	private nounKeyViews(index: number, id: string, input: Data, working: Working | undefined): Data {
		this.pendingDefinedBy.delete(id)
		this.pendingConditions.delete(id)
		this.pendingLoosen.delete(id)
		this.pendingInitials.delete(id)
		if (!isRecord(input)) return input
		let result: Data = input
		// 一開始的值（17 §9.1）寫欄位的 `key` 和 enum 的傳輸值，型別可能沿用同一批的名詞：先拿掉，整批套用之後才換（{@link resolveInitials}）。
		if (Object.hasOwn(input, INITIAL_FIELD)) {
			const { [INITIAL_FIELD]: initial, ...rest } = input
			this.pendingInitials.set(id, { index, input: initial })
			result = rest as Data
		}
		if (Object.hasOwn(input, 'type')) {
			const converted = nounTypeFromKeyView(input.type, working?.data.type, this.generateId)
			if (converted.issues.length > 0) throw new SemanticBatchError('semantic.invalid_node', `Operation ${index} is refused: the noun type is not valid. Nothing was written.`, converted.issues.map(item => ({ ...item, path: `/operations/${index}/data${item.path}` })))
			// `onlyIf` 看的欄位沿用 enum 名詞時（D509），用傳輸值寫的值先換成暫時 ID，整批套用之後才知道那個名詞的值（{@link resolveNounConditions}）。
			const written = new Map<string, string>()
			const type = mapOnlyIfValues(converted.type, (value) => {
				if (isUuidV7(value)) return value
				const placeholder = this.generateId()
				written.set(placeholder, value)
				return placeholder
			})
			if (written.size > 0) this.pendingConditions.set(id, { written, path: `/operations/${index}/data/type` })
			const source = JSON.stringify(input.type)
			for (const [field, key] of fieldKeysOf(type)) {
				if (source.includes(`{${JSON.stringify(field)}:`)) this.onlyIfKeys.delete(field)
				else this.onlyIfKeys.set(field, key)
			}
			// `loosen` 用 `key` 的路徑寫的欄位先換成暫時 ID，整批套用之後在沿用的名詞裡解析（{@link resolveLoosen}）。
			const loosen = new Map<string, Readonly<{ name: string; path: string }>>()
			const placed = mapLoosen(type, (item, _target, at) => {
				if (typeof item !== 'string') return item
				const placeholder = this.generateId()
				loosen.set(placeholder, { name: item, path: `/operations/${index}/data${at}` })
				return [placeholder]
			})
			if (loosen.size > 0) this.pendingLoosen.set(id, loosen)
			result = { ...result, type: placed }
		}
		const definedBy = input[DEFINED_BY_FIELD]
		if (isRecord(definedBy) && Object.keys(definedBy).length === 1 && definedByHasNames(definedBy)) {
			const placeholder = this.generateId()
			this.pendingDefinedBy.set(id, { placeholder, input: definedBy, path: `/operations/${index}/data/${DEFINED_BY_FIELD}` })
			result = { ...result, [DEFINED_BY_FIELD]: { [Object.keys(definedBy)[0]!]: placeholder } }
		}
		return result
	}

	/** 診斷的位置裡 `onlyIf` 看的欄位換回作者寫的 `key`（{@link onlyIfKeys}）。 */
	private writtenPath(path: string): string {
		return path.replaceAll(/(?<=\/onlyIf\/)[^/]+/gu, segment => this.onlyIfKeys.has(segment) ? jsonPointer('', this.onlyIfKeys.get(segment)!).slice(1) : segment)
	}

	/** 名詞的 `onlyIf` 用傳輸值寫的值（{@link nounKeyViews}）照整批套用之後的 enum 名詞換成 ID（D509）；換不到時整批拒絕。 */
	private async resolveNounConditions(): Promise<void> {
		if (this.pendingConditions.size === 0) return
		const nouns = new Map((await this.worldResources()).filter(resource => resource.kind === 'noun').map(resource => [resource.id, resource.data.type]))
		const issues: Diagnostic[] = []
		for (const [noun, { written, path }] of this.pendingConditions) {
			const working = this.resources.get(noun)
			if (!working) continue
			const type = resolveOnlyIfValues(mapOnlyIfValues(working.data.type, value => written.get(value) ?? value), id => nouns.get(id))
			issues.push(...validateNounType(type, path, 'storage').map(issue => ({ ...issue, path: this.writtenPath(issue.path) })))
			working.data = { ...working.data, type: type as JsonObject }
		}
		if (issues.length > 0) throw invalidNode('A noun type\'s onlyIf names a value that its enum noun does not have; nothing was written.', issues)
	}

	/** 名詞的 `loosen` 用 `key` 的路徑寫的欄位（{@link nounKeyViews}）照整批套用之後沿用的名詞換成 ID；換不到、或同一個欄位寫了兩次時整批拒絕。 */
	private async resolveLoosen(): Promise<void> {
		if (this.pendingLoosen.size === 0) return
		const world = new ExpressionWorld(await this.worldResources())
		const storedType = (id: string) => world.noun(id)?.data.type
		const issues: Diagnostic[] = []
		for (const [id, entries] of this.pendingLoosen) {
			const working = this.resources.get(id)
			if (!working) continue
			const seen = new Set<string>()
			const [first] = entries.values()
			const base = first!.path.slice(0, first!.path.indexOf('/type'))
			const type = mapLoosen(working.data.type, (item, target, at) => {
				const entry = Array.isArray(item) ? entries.get(String(item[0])) : undefined
				const noun = typeof target === 'string' ? world.noun(target) : undefined
				const found = entry ? resolveLoosenField(target, entry.name, storedType) : item as readonly string[]
				if (entry && !found) issues.push({ code: 'semantic.ref_key_unresolved', path: entry.path, message: missingFieldText(world.keyOf(String(target)) ?? String(target), noun?.type, JSON.stringify(entry.name)) })
				const key = `${at.slice(0, at.lastIndexOf('/'))}\u0000${(found ?? []).join('.')}`
				if (found && seen.has(key)) issues.push({ code: 'semantic.invalid_value', path: `${base}${at}`, message: `loosen lists the same field twice (${entry?.name ?? found.join('.')}).` })
				seen.add(key)
				return found ?? item
			})
			working.data = { ...working.data, type: type as JsonObject }
		}
		if (issues.length > 0) throw invalidNode('A noun\'s loosen names a field that does not resolve; nothing was written.', issues)
	}

	/**
	 * 這一批名詞的 `initial`（17 §9.1，和例子列的一格同一種寫法）照整批套用之後的型別換成存放的形式，再檢查整份內容。欄位名稱、enum 值對不到時照寫的留著：對不到的是自己寫的型別就由內容檢查拒絕
	 * （A 級），是沿用的名詞就照樣寫入、由 validate 報（B 級，`noun.initial_type`）。
	 */
	private async resolveInitials(): Promise<void> {
		if (this.pendingInitials.size === 0) return
		const world = new ExpressionWorld(await this.worldResources())
		const issues: Diagnostic[] = []
		for (const [noun, { index, input }] of this.pendingInitials) {
			const working = this.resources.get(noun)
			if (!working) continue
			const base = `/operations/${index}/data`
			const type = world.noun(noun)?.type
			const converted = keyToStoredValue(input, exampleColumnInfo({ noun }, world, () => undefined))
			const repeated = converted.problems.filter(problem => problem.repeated)
			issues.push(...repeated.map(problem => ({ code: NOUN_INITIAL_INVALID, path: problem.at.reduce<string>((path, step) => jsonPointer(path, step), `${base}/${INITIAL_FIELD}`), message: problem.message })))
			if (repeated.length > 0) continue
			const initial = type ? normalizeInitial(converted.value, type, world) : converted.value
			const keys = new Map(typeFieldsDeep(type ?? working.data.type as unknown as StoredNounType | undefined).map(field => [field.id, field.key]))
			try { working.data = prepareSemanticData('noun', { ...working.data, [INITIAL_FIELD]: initial }, { id: noun, data: working.data }).data }
			catch (error) {
				if (!(error instanceof SemanticValidationError)) throw error
				issues.push(...error.diagnostics.map(diagnostic => ({ ...diagnostic, path: `${base}${diagnostic.path.startsWith(`/${INITIAL_FIELD}/`) ? diagnostic.path.split('/').map(segment => keys.get(segment) ?? segment).join('/') : this.writtenPath(diagnostic.path)}` })))
			}
		}
		if (issues.length > 0) throw invalidNode('The initial of a noun cannot be written as given; nothing was written.', issues)
	}

	/**
	 * 這一批名詞用名稱寫的 `definedBy`（D468）在整批套用之後的 Workspace 上換成 ID（`defined-by-key-view.ts`）。換不到時整批拒絕，位置是請求裡的位置。
	 */
	private async resolveDefinedBy(): Promise<void> {
		if (this.pendingDefinedBy.size === 0) return
		const world = new ExpressionWorld(await this.worldResources())
		const issues: Diagnostic[] = []
		for (const [noun, entry] of this.pendingDefinedBy) {
			const working = this.resources.get(noun)
			const current = working?.data[DEFINED_BY_FIELD]
			if (!working || !isRecord(current) || !Object.values(current).includes(entry.placeholder)) continue
			const resolved = resolveDefinedByNames(entry.input, world, entry.path)
			issues.push(...resolved.issues)
			if (resolved.issues.length === 0) working.data = { ...working.data, [DEFINED_BY_FIELD]: resolved.value as JsonObject }
		}
		if (issues.length > 0) throw invalidNode('A noun\'s definedBy names a formula, predicate or decision table output that does not resolve; nothing was written.', issues)
	}

	/**
	 * 錨點用名稱寫的 `predicate`（W-03g1）換成暫時的 ID，記下來等整批套用之後解析（{@link resolveAnchorPredicates}）；錨點的 `assume`（W-03g2）換成只引用
	 * 一個暫時 ID 的 Predicate，等整批套用之後換成存放的形式（{@link resolveAnchorAssumes}）。兩者都沒有時原樣回傳。
	 */
	private anchorPredicateNames(index: number, id: string, input: Data): Data {
		this.pendingAnchorPredicates.delete(id)
		this.pendingAnchorAssumes.delete(id)
		this.pendingAnchorOutcomes.delete(id)
		this.pendingAnchorFields.delete(id)
		const namesFields = (anchor: Readonly<Record<string, unknown>>) => Object.hasOwn(anchor, 'nounId') && Array.isArray(anchor.fields) && anchor.fields.some(field => typeof field === 'string')
		const outcomeKey = (anchor: Readonly<Record<string, unknown>>) => Object.hasOwn(anchor, 'operationId') && typeof anchor.outcome === 'string' && !isUuidV7(anchor.outcome)
		if (!Array.isArray(input.anchors) || !input.anchors.some(anchor => isRecord(anchor) && (isAnchorPredicateName(anchor.predicate) || isRecord(anchor.assume) || outcomeKey(anchor) || namesFields(anchor)))) return input
		const pending: { placeholder: string; name: string; path: string }[] = []
		const assumes: { placeholder: string; input: unknown; path: string }[] = []
		const outcomes: { placeholder: string; key: string; path: string }[] = []
		const fields: { placeholder: string; name: string; path: string }[] = []
		const anchors = input.anchors.map((anchor, position) => {
			if (!isRecord(anchor)) return anchor
			let interim = anchor
			// 錨在操作上的 `outcome` 寫結果的 `key`（D489）。
			if (outcomeKey(anchor)) {
				const placeholder = this.generateId()
				outcomes.push({ placeholder, key: anchor.outcome as string, path: `/operations/${index}/data/anchors/${position}/outcome` })
				interim = { ...interim, outcome: placeholder }
			}
			// 形狀的錨點（11 §7.3）的 `fields` 寫欄位 `key` 的路徑。
			if (namesFields(anchor)) {
				interim = { ...interim, fields: (anchor.fields as readonly unknown[]).map((field, at) => {
					if (typeof field !== 'string') return field
					const placeholder = this.generateId()
					fields.push({ placeholder, name: field, path: `/operations/${index}/data/anchors/${position}/fields/${at}` })
					return [placeholder]
				}) }
			}
			if (isAnchorPredicateName(anchor.predicate)) {
				const placeholder = this.generateId()
				pending.push({ placeholder, name: anchor.predicate, path: `/operations/${index}/data/anchors/${position}/predicate` })
				interim = { ...interim, predicate: placeholder }
			}
			if (isRecord(anchor.assume)) {
				const placeholder = this.generateId()
				assumes.push({ placeholder, input: anchor.assume, path: `/operations/${index}/data/anchors/${position}/assume` })
				interim = { ...interim, assume: { predicate: placeholder } }
			}
			return interim
		})
		if (pending.length > 0) this.pendingAnchorPredicates.set(id, pending)
		if (assumes.length > 0) this.pendingAnchorAssumes.set(id, assumes)
		if (outcomes.length > 0) this.pendingAnchorOutcomes.set(id, outcomes)
		if (fields.length > 0) this.pendingAnchorFields.set(id, fields)
		return { ...input, anchors }
	}

	/**
	 * 這一批形狀的錨點用 `key` 的路徑寫的 `fields` 在整批套用之後的名詞裡換成欄位 ID 的路徑（`shape-anchors.ts`）。名詞沒有這個欄位、或同一個欄位寫了兩次時整批拒絕，位置是請求裡的
	 * 位置。
	 */
	private async resolveAnchorFields(): Promise<void> {
		if (this.pendingAnchorFields.size === 0) return
		const world = new ExpressionWorld(await this.worldResources())
		const issues: Diagnostic[] = []
		for (const [rule, entries] of this.pendingAnchorFields) {
			const working = this.resources.get(rule)
			if (!working || !Array.isArray(working.data.anchors)) continue
			const base = entries[0]!.path.slice(0, entries[0]!.path.indexOf('/anchors/'))
			working.data = { ...working.data, anchors: working.data.anchors.map((anchor, position) => {
				if (!isRecord(anchor) || typeof anchor.nounId !== 'string' || !Array.isArray(anchor.fields)) return anchor
				const noun = world.noun(anchor.nounId)
				const seen = new Set<string>()
				return { ...anchor, fields: anchor.fields.map((path, at) => {
					const entry = Array.isArray(path) ? entries.find(item => item.placeholder === path[0]) : undefined
					const found = entry ? resolveShapeField(noun?.type, entry.name) : path as readonly string[]
					if (entry && !found) issues.push({ code: 'semantic.ref_key_unresolved', path: entry.path, message: noun ? missingFieldText(world.keyOf(noun.id) ?? noun.id, noun.type, JSON.stringify(entry.name)) : `${JSON.stringify(entry.name)} cannot be resolved because the anchor's nounId ${String(anchor.nounId)} is not a noun in this change set after this batch.` })
					const key = (found ?? []).join('.')
					if (found && seen.has(key)) issues.push({ code: 'semantic.invalid_value', path: `${base}/anchors/${position}/fields/${at}`, message: `fields lists the same field twice (${entry?.name ?? key}).` })
					seen.add(key)
					return found ?? path
				}) as JsonValue }
			}) }
		}
		if (issues.length > 0) throw invalidNode('A shape anchor names a field that does not resolve; nothing was written.', issues)
	}

	/** 整批套用之後的操作內容（這一批的版本優先）；不存在、不是操作或讀不懂時是 undefined。 */
	private async operationData(id: unknown): Promise<JsonObject | undefined> {
		if (typeof id !== 'string' || !isUuidV7(id)) return undefined
		const working = await this.loadResource(id).catch((error: unknown) => {
			if (error instanceof SemanticBatchError && error.code === 'semantic.unreadable_resource') return undefined
			throw error
		})
		return working?.kind === OPERATION_RESOURCE_KIND ? working.data : undefined
	}

	/**
	 * 這一批錨點用結果的 `key` 寫的 `outcome`（D489）在整批套用之後的操作裡換成結果的 ID（ASCII 小寫比對，結果的 `key` 在操作裡唯一）。操作不存在或沒有這個 `key` 時
	 * 整批拒絕（`semantic.ref_key_unresolved`），位置是請求裡的位置。
	 */
	private async resolveAnchorOutcomes(): Promise<void> {
		if (this.pendingAnchorOutcomes.size === 0) return
		const issues: Diagnostic[] = []
		for (const [rule, entries] of this.pendingAnchorOutcomes) {
			const working = this.resources.get(rule)
			if (!working || !Array.isArray(working.data.anchors)) continue
			const ids = new Map<string, string>()
			const anchors = working.data.anchors
			for (const entry of entries) {
				const anchor = anchors.find(item => isRecord(item) && item.outcome === entry.placeholder) as Record<string, unknown> | undefined
				const data = await this.operationData(anchor?.operationId)
				const found = data === undefined ? undefined : operationOutcomes(data).find(outcome => outcomeKeyMatch(outcome.key) === outcomeKeyMatch(entry.key))
				if (found) ids.set(entry.placeholder, found.id)
				else issues.push({ code: 'semantic.ref_key_unresolved', path: entry.path, message: data === undefined ? `outcome: ${JSON.stringify(entry.key)} cannot be resolved because the anchor's operationId ${String(anchor?.operationId)} is not an operation in this change set after this batch; write the outcome's ID, or fix operationId (11 §7.3, D489).` : `outcome: ${JSON.stringify(entry.key)} is not the key of an outcome of the operation ${String(anchor?.operationId)} (${operationOutcomes(data).map(outcome => outcome.key).join(', ')}); write one of those keys, or the outcome's ID (11 §7.3, D489).` })
			}
			working.data = { ...working.data, anchors: anchors.map(anchor => isRecord(anchor) && typeof anchor.outcome === 'string' && ids.has(anchor.outcome) ? { ...anchor, outcome: ids.get(anchor.outcome)! } : anchor) }
		}
		if (issues.length > 0) throw invalidNode('An anchor on an operation names an outcome that does not resolve; nothing was written.', issues)
	}

	/**
	 * 效果用結果的 `key` 寫的 `outcome`（D463、D489）：在這條 Rule 的 `effect` 錨點的結果裡找（ASCII 小寫比對）。找不到、或對到兩個以上（錨在不同操作上、`key` 相同的結果）
	 * 時收進 `issues`，位置是請求裡的位置。寫了 `operationId` 時只在那個操作的結果裡找，`outcome` 寫 ID 也要是它的結果；`operationId` 不存（D535）。
	 */
	private async effectOutcomeIds(data: JsonObject, base: string, keyPath: (path: string) => string, issues: Diagnostic[]): Promise<JsonObject> {
		const expression = data.expression
		if (!isRecord(expression) || !Array.isArray(expression.effects) || !expression.effects.some(effect => isRecord(effect) && (Object.hasOwn(effect, 'operationId') || (typeof effect.outcome === 'string' && !isUuidV7(effect.outcome))))) return data
		const candidates: { operation: string; id: string; key: string; shown: string }[] = []
		const nameOf = (operation: JsonObject | undefined, id: unknown) => typeof operation?.key === 'string' ? operation.key : String(id)
		for (const anchor of Array.isArray(data.anchors) ? data.anchors : []) {
			if (!isRecord(anchor) || anchor.kind !== 'effect' || typeof anchor.outcome !== 'string' || typeof anchor.operationId !== 'string') continue
			const operation = await this.operationData(anchor.operationId)
			const outcome = operationOutcomes(operation).find(item => item.id === anchor.outcome)
			if (outcome && !candidates.some(item => item.id === outcome.id)) candidates.push({ operation: anchor.operationId, id: outcome.id, key: outcome.key, shown: `${nameOf(operation, anchor.operationId)}.${outcome.key}` })
		}
		const effects: unknown[] = []
		for (const [position, written] of expression.effects.entries()) {
			if (!isRecord(written)) {
				effects.push(written)
				continue
			}
			const { operationId, ...effect } = written
			effects.push(effect)
			const refuse = (code: string, field: string, message: string) => issues.push({ code, path: `${base}${keyPath(`/expression/effects/${position}/${field}`)}`, message })
			const scoped = Object.hasOwn(written, 'operationId')
			const operation = scoped ? await this.operationData(operationId) : undefined
			if (scoped && operation === undefined) {
				refuse('semantic.ref_key_unresolved', 'operationId', `operationId: ${JSON.stringify(operationId)} is not an operation in this change set after this batch; write the key, tmp: alias or ID of an operation this Rule has an effect anchor on, or leave operationId out (11 §7.3, D535).`)
				continue
			}
			// 不是字串的 `outcome` 由內容檢查拒絕。
			if (typeof effect.outcome !== 'string') continue
			const outcome = effect.outcome
			const own = operationOutcomes(operation)
			const name = nameOf(operation, operationId)
			const listed = own.map(item => item.key).join(', ')
			if (isUuidV7(outcome)) {
				if (scoped && !own.some(item => item.id === outcome)) refuse('semantic.effect_invalid', 'outcome', `outcome: ${outcome} is not an outcome of the operation ${name} (${listed}) named by operationId; write one of its outcomes, or fix operationId (11 §7.3, D535).`)
				continue
			}
			const matches = candidates.filter(item => (!scoped || item.operation === operationId) && outcomeKeyMatch(item.key) === outcomeKeyMatch(outcome))
			if (matches.length === 1) effects[position] = { ...effect, outcome: matches[0]!.id }
			else if (matches.length > 1) refuse('semantic.ref_key_ambiguous', 'outcome', `outcome: ${JSON.stringify(outcome)} is the key of outcomes of more than one operation this Rule has an effect anchor on: ${matches.map(item => `${item.shown} = ${item.id}`).join(', ')}. Add operationId to the effect to say which operation, or write the outcome's ID (11 §7.3, D489, D535).`)
			else if (scoped && !own.some(item => outcomeKeyMatch(item.key) === outcomeKeyMatch(outcome))) refuse('semantic.ref_key_unresolved', 'outcome', `outcome: ${JSON.stringify(outcome)} is not the key of an outcome of the operation ${name} (${listed}); write one of those keys, or the outcome's ID (11 §7.3, D535).`)
			// 沒有錨點的結果寫 ID 也會被拒絕，只能補錨點或改寫別的結果。
			else refuse('semantic.ref_key_unresolved', 'outcome', `outcome: ${scoped ? `${name}.${outcome}` : JSON.stringify(outcome)} is not an outcome this Rule has an effect anchor on (${candidates.map(item => item.shown).join(', ') || 'none'}); write one of those, or add an effect anchor on the outcome to this Rule (11 §7.3, D489).`)
		}
		return { ...data, expression: { ...expression, effects } as JsonObject }
	}

	/** 主張的 `{ happens }` 用結果的 `key` 寫的 `outcome`（17 §2）：在它的操作的結果裡找（ASCII 小寫比對）。找不到時收進 `issues`，位置是請求裡的位置。 */
	private async claimOutcomeIds(data: JsonObject, base: string, keyPath: (path: string) => string, issues: Diagnostic[]): Promise<JsonObject> {
		const expression = data.expression
		if (!isRecord(expression) || !Object.hasOwn(expression, 'claims')) return data
		const operations = new Map<unknown, JsonObject | undefined>()
		mapHappens(expression.claims, '', node => operations.set(node.happens.operationId, undefined))
		for (const id of operations.keys()) operations.set(id, await this.operationData(id))
		const claims = mapHappens(expression.claims, '/expression/claims', (node, at) => {
			const { operationId, outcome } = node.happens
			if (typeof outcome !== 'string' || isUuidV7(outcome)) return node
			const own = operationOutcomes(operations.get(operationId))
			const found = own.find(item => outcomeKeyMatch(item.key) === outcomeKeyMatch(outcome))
			if (found) return { happens: { ...node.happens, outcome: found.id } }
			issues.push({ code: 'semantic.ref_key_unresolved', path: `${base}${keyPath(`${at}/happens/outcome`)}`, message: operations.get(operationId) === undefined
				? `outcome: ${JSON.stringify(outcome)} cannot be resolved, because the operationId of this happens, ${JSON.stringify(operationId)}, is not an operation in this change set after this batch; fix operationId, or write the outcome's ID (17 §2).`
				: `outcome: ${JSON.stringify(outcome)} is not the key of an outcome of the operation this happens names (${own.map(item => item.key).join(', ')}); write one of those keys, or leave outcome out when any outcome counts (17 §2).` })
			return node
		})
		return { ...data, expression: { ...expression, claims } as JsonObject }
	}

	/**
	 * 這一批錨點用名稱寫的 `predicate` 在整批套用之後的 Workspace 上換成 Predicate 的 ID（W-03g1，`anchor-predicate-key-view.ts`）。換不到時整批拒絕，位置是請求裡的
	 * 位置。
	 */
	private async resolveAnchorPredicates(): Promise<void> {
		if (this.pendingAnchorPredicates.size === 0) return
		const world = new ExpressionWorld(await this.worldResources())
		const issues: Diagnostic[] = []
		for (const [rule, entries] of this.pendingAnchorPredicates) {
			const working = this.resources.get(rule)
			if (!working || !Array.isArray(working.data.anchors)) continue
			const ids = new Map<string, string>()
			for (const entry of entries) {
				const resolved = resolveAnchorPredicateName(entry.name, rule, world, entry.path)
				if ('id' in resolved) ids.set(entry.placeholder, resolved.id)
				else issues.push(resolved.issue)
			}
			working.data = { ...working.data, anchors: working.data.anchors.map(anchor => isRecord(anchor) && typeof anchor.predicate === 'string' && ids.has(anchor.predicate) ? { ...anchor, predicate: ids.get(anchor.predicate)! } : anchor) }
		}
		if (issues.length > 0) throw invalidNode('An invariant anchor names a Predicate that does not resolve; nothing was written.', issues)
	}

	/**
	 * 這一批錨點的 `assume` 在整批套用之後的 Workspace 上換成存放的形式（W-03g2，D368）：名稱換成 ID（`convertAnchorAssume`）、檢查是不是一段合法的
	 * Predicate、數值字面值轉成正規形式（D369）。換不到或不合法時整批拒絕，位置是請求裡的位置。
	 */
	private async resolveAnchorAssumes(): Promise<void> {
		if (this.pendingAnchorAssumes.size === 0) return
		const world = new ExpressionWorld(await this.worldResources())
		const issues: Diagnostic[] = []
		for (const [rule, entries] of this.pendingAnchorAssumes) {
			const working = this.resources.get(rule)
			if (!working || !Array.isArray(working.data.anchors)) continue
			const converted = new Map<string, JsonValue>()
			for (const entry of entries) {
				const result = convertAnchorAssume(entry.input, rule, world, entry.path)
				const found = result.issues.length > 0 ? result.issues : storedPredicateIssues(result.assume, entry.path, ANCHOR_ASSUME_INVALID)
				issues.push(...found)
				if (found.length === 0) converted.set(entry.placeholder, normalizeExpressionLiterals(result.assume) as JsonValue)
			}
			working.data = { ...working.data, anchors: working.data.anchors.map((anchor) => {
				const placeholder = isRecord(anchor) && isRecord(anchor.assume) && typeof anchor.assume.predicate === 'string' ? anchor.assume.predicate : undefined
				return placeholder !== undefined && converted.has(placeholder) ? { ...(anchor as JsonObject), assume: converted.get(placeholder)! } : anchor
			}) }
		}
		if (issues.length > 0) throw invalidNode('The assume of an invariant anchor cannot be written as given; nothing was written.', issues)
	}

	/**
	 * Scenario 的 `examples` 和步驟的值佔位（W-03f）：例子表的欄要讀整批套用之後的名詞、公式、Predicate 和決策表，所以先拿掉 `examples`、值的佔位暫時換成
	 * 空的文字片段（位置不變，其他欄位的診斷位置照舊），讓 `prepare` 檢查其他欄位；{@link resolveExpressions} 再換成存放的形式、放回去、檢查整份內容。
	 */
	private scenarioKeyViews(index: number, id: string, input: Data, working: Working | undefined): Data {
		if (!isRecord(input)) {
			this.pendingExamples.delete(id)
			return input
		}
		const hasExamples = Object.hasOwn(input, EXAMPLES_FIELD)
		const placeholder = (fragment: unknown) => isRecord(fragment) && Object.hasOwn(fragment, 'value')
		const hasValues = SCENARIO_SECTIONS.some(section => Array.isArray(input[section]) && (input[section] as unknown[]).some(step => isRecord(step) && Array.isArray(step.text) && step.text.some(placeholder)))
		if (!hasExamples && !hasValues) {
			this.pendingExamples.delete(id)
			return input
		}
		const steps: Record<string, unknown> = {}
		const interim: Record<string, unknown> = { ...input }
		delete interim[EXAMPLES_FIELD]
		for (const section of SCENARIO_SECTIONS) {
			const list = input[section]
			if (!Array.isArray(list)) continue
			steps[section] = list
			interim[section] = list.map(step => isRecord(step) && Array.isArray(step.text) ? { ...step, text: step.text.map(fragment => placeholder(fragment) ? { text: '' } : fragment) } : step)
		}
		this.pendingExamples.set(id, { index, input: input[EXAMPLES_FIELD], hasExamples, existing: this.pendingExamples.get(id)?.existing ?? working?.data[EXAMPLES_FIELD], steps })
		return interim
	}

	/**
	 * 這一批 Rule 的 `expression`（key 檢視）換成存放的形式（`expression-key-view.ts`）：名稱在整批套用之後的 Workspace 上解析，引用存 ID；
	 * 換好之後放回 Rule、照 `prepareSemanticData` 檢查整份內容（包括閉包在這條 Rule 裡的型別檢查）。解析不到、或內容不合法時整批拒絕，
	 * 位置是 key 檢視裡的位置。
	 */
	async resolveExpressions(): Promise<void> {
		await this.resolveNounConditions()
		await this.resolveLoosen()
		await this.resolveInitials()
		await this.resolveAnchorOutcomes()
		await this.resolveAnchorFields()
		await this.resolveRuleContent()
		await this.resolveDefinedBy()
		await this.resolveAnchorPredicates()
		await this.resolveAnchorAssumes()
		await this.resolveExamples()
		await this.checkBatchElementIds()
	}

	/**
	 * 整批的最終元素 ID（11 §2「其他帶 ID 的內嵌元素」〔推得：D57、D352、D356〕）：寫入時從明寫的元素看——Workspace 範圍的元素（公式、Predicate、決策表和它的
	 * 輸出、例子列、操作的結果）新帶進來的 ID 要和所有其他元素對照；持有者範圍的元素（名詞的欄位和 enum 值、決策表的輸入欄、規則、不可能的組合、例子表的欄、作者撰寫的性質）
	 * 只對照同一個持有者，由那個資源自己的檢查做；跨檔案的重複由 validate 報（20 §7）。
	 *
	 * 各個轉換用 `takenIds` 對照磁碟上的資源和這一批沒有改寫那一種內容的資源，但看不到這一批正在改寫的公式、決策表和例子表（`takenIds` 跳過它們）。這裡補上那一塊：
	 * 這一批改寫的資源裡新帶進來的 Workspace 範圍元素（寫入前那個資源沒有這個 ID），和這一批其他改寫的資源（換好之後的內容）以及同一個資源的其他元素對照。兩者
	 * 合起來涵蓋所有其他元素，結果和這一批還碰到哪些資源無關；原本就有的 ID（照讀到的原樣寫回）不在寫入時拒絕，由 validate 報。
	 */
	private async checkBatchElementIds(): Promise<void> {
		const operations = [...this.resources.values()].filter(working => working.kind === 'operation').map(working => working.id)
		const pending = new Set([...this.pendingExpressions.keys(), ...this.pendingTables.keys(), ...[...this.pendingExamples].filter(([, item]) => item.hasExamples).map(([id]) => id), ...operations])
		if (pending.size === 0) return
		// 操作沒有自己的轉換去對照這一批以外的元素，在這裡對照（D552 (7)）；ID 都是工具配發的時候不用。
		const taken: TakenIds = this.writtenOutcomeIds ? await this.takenIds(new ExpressionWorld(await this.worldResources())) : () => undefined
		type Element = Readonly<{ resource: string; kind: string; id: string; path: string; workspace: boolean }>
		const elementsOf = (kind: string, resource: string, data: JsonObject | undefined): Element[] => {
			if (!data) return []
			const found: Element[] = []
			if (kind === 'rule') {
				for (const definition of ruleDefinitions(data.expression)) found.push({ resource, kind: definition.kind, id: definition.id, path: definition.path, workspace: true })
				for (const value of inlineEnumValues(data.expression)) found.push({ resource, kind: 'enum value', id: value.id, path: value.path, workspace: false })
				for (const element of decisionTableElements(data.decisionTable)) found.push({ resource, kind: element.kind, id: element.id, path: `/decisionTable${element.path}`, workspace: element.kind === 'decisionTable' || element.kind === 'decisionTableOutput' })
			}
			else if (kind === 'scenario') {
				for (const element of examplesElements(data[EXAMPLES_FIELD])) found.push({ resource, kind: element.kind === 'exampleRow' ? 'row' : 'column', id: element.id, path: `${element.path}/id`, workspace: element.kind === 'exampleRow' })
			}
			else if (kind === 'operation' && Array.isArray(data.outcomes)) {
				for (const [index, outcome] of data.outcomes.entries()) if (isRecord(outcome) && isUuidV7(outcome.id)) found.push({ resource, kind: OUTCOME_ELEMENT_KIND, id: outcome.id, path: `/outcomes/${index}/id`, workspace: true })
			}
			return found
		}
		const all: Element[] = []
		for (const id of pending) {
			const working = this.resources.get(id)
			// 已軟刪除的操作的結果照樣佔著 ID：復原之後才不會重複。
			if (working && (!working.deleted || working.kind === 'operation')) all.push(...elementsOf(working.kind, id, working.data))
		}
		const byId = new Map<string, Element[]>()
		for (const element of all) byId.set(element.id, [...(byId.get(element.id) ?? []), element])
		// 每個資源只展開一次：一批可以有很多個操作，各有上千個結果。
		const held = new Map<string, ReadonlySet<string>>()
		const heldBefore = (working: Working): ReadonlySet<string> => {
			const found = held.get(working.id) ?? new Set(elementsOf(working.kind, working.id, working.base?.data).map(before => before.id))
			held.set(working.id, found)
			return found
		}
		const issues: Diagnostic[] = []
		for (const element of all) {
			if (!element.workspace) continue
			const working = this.resources.get(element.resource)!
			// 寫入前這個資源就有的 ID 不是新帶進來的（D352、D356：在持有它的地方找得到）。
			if (heldBefore(working).has(element.id)) continue
			const others = (byId.get(element.id) ?? []).filter(other => other !== element)
			const occupant = element.kind === OUTCOME_ELEMENT_KIND ? taken(element.id) : undefined
			if (others.length === 0 && occupant === undefined) continue
			const named = [...(occupant === undefined ? [] : [occupant]), ...others.map(other => other.resource === element.resource ? `the ${other.kind} at ${other.path} of this ${working.kind}` : `the ${other.kind} of the ${this.resources.get(other.resource)!.kind} ${other.resource}`)]
			const path = working.lastFull ? `/operations/${working.lastFull.index}/data${working.lastFull.mapPath(element.path)}` : `/operations/${working.touched.at(-1) ?? 0}`
			issues.push({ code: 'semantic.element_id_duplicate', path, message: `${element.id} is also the ID of ${[...new Set(named)].join(', ')} after this batch; ${/^[aeiou]/u.test(element.kind) ? 'an' : 'a'} ${element.kind}'s ID is unique in the Workspace, so a written id must be one this ${working.kind} already holds or one nothing else uses (11 §2, ${element.kind === OUTCOME_ELEMENT_KIND ? 'D552' : 'D352, D356'}). Leave the id out to get a new one.` })
		}
		if (issues.length > 0) throw invalidNode('An element ID written in the batch is already used by another element; nothing was written.', issues)
	}

	private async resolveRuleContent(): Promise<void> {
		if (this.pendingExpressions.size === 0 && this.pendingTables.size === 0 && this.pendingTableExamples.size === 0) return
		/**
		 * 名稱照整批套用之後的狀態解析（D486 (2)）：公式、Predicate 和決策表的欄可以用名稱讀這一批新建、改名的表的輸出（`{ output: "表.輸出" }`），決策表的欄也讀這一批
		 * 換好的公式和 Predicate，兩邊互相依賴。所以換兩輪：第一輪公式和 Predicate 在改寫前的表上換、表在第一輪換好的公式上換，只為了配發 ID（問題先不報）；第二輪
		 * 兩邊都在第一輪換好的版本上換（`existing` 是第一輪的結果，元素照 `key` 沿用第一輪配發的 ID），這一輪的問題才報。沒有改寫決策表時只換一輪（和以前相同）。
		 */
		const base = await this.worldResources()
		const withRules = (expressionsOf: ReadonlyMap<string, unknown>, tablesOf: ReadonlyMap<string, unknown>) => new ExpressionWorld(base.map((resource) => {
			if (resource.kind !== 'rule') return resource
			const expression = expressionsOf.get(resource.id)
			const table = !Object.hasOwn(resource.data, 'decisionTable') ? tablesOf.get(resource.id) : undefined
			return { ...resource, data: { ...resource.data, ...(isRecord(expression) ? { expression: expression as JsonObject } : {}), ...(isRecord(table) ? { decisionTable: table as JsonObject } : {}) } }
		}))
		const existingTables = new Map([...this.pendingTables].map(([rule, item]) => [rule, item.existing]))
		const taken = await this.takenIds(withRules(new Map(), existingTables))
		const pending = [...this.pendingExpressions.entries()]
		const tablePending = [...this.pendingTables.entries()]
		const lifecycles = this.pendingTables.size > 0 ? await this.lifecycleModels([...this.pendingTables.values()].map(item => item.input)) : undefined
		// 明寫的 ID 是不是那條 Rule 自己的，兩輪都照寫入前的內容（`owned`）判斷；`existing` 只是沿用 ID 的來源。
		const convertRound = (expressionExisting: ReadonlyMap<string, unknown>, expressionWorld: ExpressionWorld, tableExisting: ReadonlyMap<string, unknown>, tableWorldOf: (converted: ReadonlyMap<string, unknown>) => ExpressionWorld) => {
			const conversions = convertExpressions(pending.map(([rule, item]) => ({ rule, input: item.input, existing: expressionExisting.get(rule), owned: item.existing, path: `/operations/${item.index}/data/expression` })), expressionWorld, this.generateId, taken, this.claims)
			const converted = new Map(conversions.map((conversion, position) => [pending[position]![0], conversion.expression]))
			const tableConversions = tablePending.length > 0 ? convertDecisionTables(tablePending.map(([rule, item]) => ({ rule, input: item.input, existing: tableExisting.get(rule), owned: item.existing, path: `/operations/${item.index}/data/decisionTable`, anchors: this.resources.get(rule)?.data.anchors })), tableWorldOf(converted), lifecycles!, this.generateId, taken) : []
			return { conversions, converted, tableConversions }
		}
		const originalExpressions = new Map(pending.map(([rule, item]) => [rule, item.existing]))
		let round = convertRound(originalExpressions, withRules(new Map(), existingTables), existingTables, converted => withRules(converted, existingTables))
		if (tablePending.length > 0) {
			const first = round
			const firstTables = new Map(tablePending.map(([rule, item], position) => [rule, isRecord(first.tableConversions[position]?.table) ? first.tableConversions[position]!.table : item.existing]))
			const firstExpressions = new Map(pending.map(([rule, item]) => [rule, isRecord(first.converted.get(rule)) ? first.converted.get(rule) : item.existing]))
			round = convertRound(firstExpressions, withRules(new Map(), firstTables), firstTables, converted => withRules(converted, firstTables))
		}
		const { conversions, tableConversions } = round
		const issues = conversions.flatMap(conversion => conversion.issues)
		if (issues.length > 0) throw invalidNode('A formula or predicate of the batch cannot be written as given; nothing was written.', issues)
		const expressions = new Map(conversions.map((conversion, position) => [pending[position]![0], { conversion, index: pending[position]![1].index }]))
		const tables = new Map<string, { conversion: DecisionTableConversion; index: number }>()
		const tableIssues = tableConversions.flatMap(conversion => conversion.issues)
		if (tableIssues.length > 0) throw invalidNode('A decision table of the batch cannot be written as given; nothing was written.', tableIssues)
		for (const [position, conversion] of tableConversions.entries()) tables.set(tablePending[position]![0], { conversion, index: tablePending[position]![1].index })
		for (const rule of new Set([...expressions.keys(), ...tables.keys(), ...this.pendingTableExamples.keys()])) {
			const working = this.resources.get(rule)
			const expression = expressions.get(rule)
			const table = tables.get(rule)
			const example = this.pendingTableExamples.get(rule)
			if (!working || (expression?.conversion.expression === undefined && table?.conversion.table === undefined && example === undefined)) continue
			const index = Math.max(expression?.index ?? -1, table?.index ?? -1, example?.index ?? -1)
			const base = `/operations/${index}/data`
			const keyPath = (path: string) => {
				let mapped = `${base}${path}`
				if (expression) mapped = expression.conversion.keyPath(mapped)
				if (table) mapped = table.conversion.keyPath(mapped)
				return mapped.slice(base.length)
			}
			const data: JsonObject = { ...working.data, ...(expression?.conversion.expression === undefined ? {} : { expression: expression.conversion.expression }), ...(table?.conversion.table === undefined ? {} : { decisionTable: table.conversion.table as JsonObject }) }
			if (example) data[RULE_DECISION_TABLE_EXAMPLE_FIELD] = tableExampleId(example.input, data.decisionTable, `/operations/${example.index}/data/${RULE_DECISION_TABLE_EXAMPLE_FIELD}`)
			const outcomeIssues: Diagnostic[] = []
			const withEffects = await this.effectOutcomeIds(data, base, keyPath, outcomeIssues)
			if (outcomeIssues.length > 0) throw invalidNode('An effect names an outcome that does not resolve; nothing was written.', outcomeIssues)
			const withOutcomes = this.claims ? await this.claimOutcomeIds(withEffects, base, keyPath, outcomeIssues) : withEffects
			if (outcomeIssues.length > 0) throw invalidNode('A claim names an outcome that does not resolve; nothing was written.', outcomeIssues)
			let prepared: ReturnType<typeof prepareSemanticData>
			try { prepared = prepareSemanticData('rule', withOutcomes, { id: working.id, data: working.data }, { claims: this.claims }) }
			catch (error) {
				if (!(error instanceof SemanticValidationError)) throw error
				throw invalidNode(`Operation ${index} is refused: ${error.message} Nothing was written.`, error.diagnostics.map(diagnostic => ({ ...diagnostic, path: `${base}${keyPath(diagnostic.path)}` })))
			}
			working.data = prepared.data
			const last = working.lastFull
			if (last?.index === index) working.lastFull = { index: last.index, mapPath: path => keyPath(last.mapPath(path)) }
		}
	}

	/** 決策表的 key 檢視讀到的 Lifecycle（這一批的版本優先，其他讀磁碟），同步查詢用；`inputs` 是這一批的 `decisionTable` 輸入。 */
	private async lifecycleModels(inputs: readonly unknown[]): Promise<LifecycleModelLookup> {
		const ids = new Set<string>()
		for (const input of inputs) {
			if (!isRecord(input) || !Array.isArray(input.inputs)) continue
			for (const column of input.inputs) {
				const source = isRecord(column) && isRecord(column.source) ? column.source : column
				if (isRecord(source) && typeof source.lifecycleId === 'string' && isUuidV7(source.lifecycleId)) ids.add(source.lifecycleId)
			}
		}
		// guard 的事件在 condition 錨點的 Lifecycle 裡找。
		for (const rule of this.pendingTables.keys()) {
			const anchors = this.resources.get(rule)?.data.anchors
			if (Array.isArray(anchors)) for (const anchor of anchors) if (isRecord(anchor) && typeof anchor.lifecycleId === 'string' && isUuidV7(anchor.lifecycleId)) ids.add(anchor.lifecycleId)
		}
		const models = new Map<string, LifecycleModel | undefined>()
		for (const id of ids) {
			const doc = this.batchLifecycles.get(id)
			let model: LifecycleModel | undefined
			if (doc) model = lifecycleModelOf(doc)
			else {
				const working = await this.loadResource(id).catch((error: unknown) => {
					if (error instanceof SemanticBatchError && error.code === 'semantic.unreadable_resource') return undefined
					throw error
				})
				model = working?.kind === LIFECYCLE_RESOURCE_KIND ? lifecycleModelOf(working.data) : undefined
			}
			models.set(id, model)
		}
		return id => models.get(id)
	}

	/**
	 * 這一批 Scenario 的 `examples`（key 檢視）換成存放的形式，步驟裡用名稱寫的值佔位換成欄 ID（W-03f，`examples-key-view.ts`）：名稱在整批套用之後的
	 * Workspace 上解析（公式、Predicate 和決策表已經換好）。換好之後放回 Scenario、照 `prepareSemanticData` 檢查整份內容。解析不到、或內容不合法時整批
	 * 拒絕，位置是請求裡的位置。
	 */
	private async resolveExamples(): Promise<void> {
		if (this.pendingExamples.size === 0) return
		const world = new ExpressionWorld(await this.worldResources())
		const taken = await this.takenIds(world)
		const pending = [...this.pendingExamples.entries()].filter(([, item]) => item.hasExamples)
		const lifecycles = await this.exampleLifecycles(pending.map(([, item]) => item.input))
		const conversions = new Map<string, ExamplesConversion>()
		// 受測的操作（D490 (1)）：步驟裡的名稱已經換成 ID（`resolveKeys`）；結果欄的 key 依它解析。讀到的內容原樣寫回時，引用片段還帶著讀取的輸出欄位
		// （`kind`、`key`、`display`、`status`），先拿掉再找。
		const stepsOf = (scenario: string, steps: Record<string, unknown>): Record<string, unknown> => {
			const data: Record<string, unknown> = { ...this.resources.get(scenario)?.data, ...steps }
			if (Array.isArray(data.when)) data.when = data.when.map(step => isRecord(step) ? { ...step, text: stripOutputFields(step.text) } : step)
			return data
		}
		const converted = convertExamples(pending.map(([scenario, item]) => {
			const data = stepsOf(scenario, item.steps)
			const operation = operationUnderTest(data, id => world.operation(id)).id
			const noWhenRefs = whenRefs(data).length === 0
			return { scenario, input: item.input, existing: item.existing, path: `/operations/${item.index}/data/${EXAMPLES_FIELD}`, ...(operation === undefined ? {} : { operation }), ...(noWhenRefs ? { noWhenRefs } : {}) }
		}), world, lifecycles, this.generateId, taken)
		const issues = converted.flatMap(conversion => conversion.issues)
		for (const [position, conversion] of converted.entries()) conversions.set(pending[position]![0], conversion)
		const updates: { working: Working; index: number; data: Record<string, unknown> }[] = []
		for (const [scenario, item] of this.pendingExamples) {
			const working = this.resources.get(scenario)
			if (!working) continue
			const conversion = conversions.get(scenario)
			const column = conversion?.column ?? ((name: string) => ({ problem: `${JSON.stringify(name)} is not a column: this Scenario has no examples table.` }))
			const steps = resolveStepValues(item.steps, SCENARIO_SECTIONS, column, `/operations/${item.index}/data`)
			issues.push(...steps.issues)
			const data: Record<string, unknown> = { ...working.data, ...steps.steps }
			if (item.hasExamples && conversion?.examples !== undefined) data[EXAMPLES_FIELD] = conversion.examples
			updates.push({ working, index: item.index, data })
		}
		if (issues.length > 0) throw invalidNode('An examples table or value placeholder of the batch cannot be written as given; nothing was written.', issues)
		for (const { working, index, data } of updates) {
			const base = `/operations/${index}/data`
			let prepared: ReturnType<typeof prepareSemanticData>
			// 例子表的十進位字串只在數值欄正規化（text 欄照寫的存，D467）：欄的型別由整批套用之後的名詞、定義查。
			const examples = isRecord(data[EXAMPLES_FIELD]) ? data[EXAMPLES_FIELD] : undefined
			const columnInfos = new Map((['inputs', 'expects'] as const).flatMap(field => Array.isArray(examples?.[field]) ? examples[field].filter(isRecord).filter(column => typeof column.id === 'string' && isRecord(column.source)).map(column => [column.id as string, exampleColumnInfo(column.source as never, world, lifecycles, operationUnderTest(data, id => world.operation(id)).id)] as const) : []))
			const exampleNumeric = (column: string, field?: string) => exampleColumnNumeric(columnInfos.get(column), field)
			try { prepared = prepareSemanticData('scenario', data, working.base ? { id: working.id, data: working.base.data } : undefined, { exampleNumeric }) }
			catch (error) {
				if (!(error instanceof SemanticValidationError)) throw error
				throw invalidNode(`Operation ${index} is refused: ${error.message} Nothing was written.`, error.diagnostics.map(diagnostic => ({ ...diagnostic, path: `${base}${diagnostic.path}` })))
			}
			working.data = prepared.data
			if (working.lastFull?.index === index) working.lastFull = { index, mapPath: path => path }
		}
	}

	/** 例子表的狀態欄讀到的 Lifecycle（這一批的版本優先，其他讀磁碟），同步查詢用；`inputs` 是這一批的 `examples` 輸入。 */
	private async exampleLifecycles(inputs: readonly unknown[]): Promise<ExampleLifecycleLookup> {
		const ids = new Set<string>()
		for (const input of inputs) {
			if (!isRecord(input) || !Array.isArray(input.inputs)) continue
			for (const column of input.inputs) {
				const source = isRecord(column) && isRecord(column.source) ? column.source : column
				if (isRecord(source) && typeof source.lifecycleId === 'string' && isUuidV7(source.lifecycleId)) ids.add(source.lifecycleId)
			}
		}
		const found = new Map<string, Readonly<{ deleted: boolean; model?: LifecycleModel }>>()
		for (const id of ids) {
			const doc = this.batchLifecycles.get(id)
			if (doc) {
				const model = lifecycleModelOf(doc)
				found.set(id, { deleted: this.resources.get(id)?.deleted ?? false, ...(model ? { model } : {}) })
				continue
			}
			const working = await this.loadResource(id).catch((error: unknown) => {
				if (error instanceof SemanticBatchError && error.code === 'semantic.unreadable_resource') return undefined
				throw error
			})
			if (working?.kind !== LIFECYCLE_RESOURCE_KIND) continue
			const model = lifecycleModelOf(working.data)
			found.set(id, { deleted: working.deleted, ...(model ? { model } : {}) })
		}
		return id => found.get(id)
	}

	/**
	 * 明寫的公式、Predicate 的 `id` 被誰用了（11 §2〔推得：D352、D356〕：唯一範圍是整個 Workspace）：每個集合的資源（包括這一批新建的）、名詞的
	 * 欄位和 enum 值、公式直接寫的 enum 值，以及別條 Rule 的公式和 Predicate（這一批要改寫 `expression` 的 Rule 不算，它們自己的元素由
	 * `convertExpressions` 對照）。
	 */
	private async takenIds(world: ExpressionWorld): Promise<TakenIds> {
		const taken = new Map<string, string>()
		await this.engine.withReadLock(async () => {
			const lookup = this.engine.lookupUnlocked()
			for (const kind of lookup.kinds) for (const id of await lookup.ids(kind)) taken.set(id, `the ${kind} ${id}`)
		})
		for (const working of this.resources.values()) taken.set(working.id, `the ${working.kind} ${working.id}`)
		for (const noun of world.nouns()) for (const element of nounTypeElements(noun.data.type)) taken.set(element.id, `${element.kind === 'field' ? 'a field' : 'an enum value'} of the noun ${noun.id}`)
		for (const definition of world.definitions()) {
			if (this.pendingExpressions.has(definition.rule)) continue
			taken.set(definition.id, `the ${definition.kind} ${definition.element.key} of the Rule ${definition.rule}`)
		}
		for (const rule of world.rules()) {
			if (!this.pendingExpressions.has(rule.id)) for (const value of inlineEnumValues(rule.data.expression)) taken.set(value.id, `an enum value of the formula ${value.definition}`)
			// 決策表和它的輸出（W-03e）：唯一範圍是整個 Workspace（11 §2〔推得：D57、D352、D356〕）。
			if (!this.pendingTables.has(rule.id)) for (const element of decisionTableElements(rule.data.decisionTable)) taken.set(element.id, `the ${element.kind} ${element.id} of the Rule ${rule.id}`)
		}
		// 操作的結果（D552 (7)），已軟刪除的也算；這一批碰到的操作由 {@link checkBatchElementIds} 對照。
		for (const operation of world.operations()) if (!this.resources.has(operation.id)) for (const outcome of operationOutcomes(operation.data)) taken.set(outcome.id, `the outcome ${outcome.key} of the operation ${operation.id}`)
		// 例子表的欄和列（W-03f）：列的唯一範圍是整個 Workspace（D356）；這一批要改寫例子表的 Scenario 自己的元素由 `convertExamples` 對照。
		for (const scenario of await this.scenarioResources()) {
			if (this.pendingExamples.has(scenario.id)) continue
			for (const element of examplesElements(scenario.data[EXAMPLES_FIELD])) taken.set(element.id, `${element.kind === 'exampleRow' ? 'a row' : 'a column'} of the Scenario ${scenario.id}`)
		}
		return id => taken.get(id)
	}

	/** 磁碟上的 Scenario（一批最多讀一次：公式、決策表和例子表的 ID 檢查共用）。 */
	private diskScenarios: Promise<ReadonlyMap<string, JsonObject>> | undefined

	/** 整批套用之後的 Scenario（這一批的版本優先），給例子列的 ID 用。 */
	private async scenarioResources(): Promise<readonly Readonly<{ id: string; data: JsonObject }>[]> {
		this.diskScenarios ??= this.engine.withReadLock(async () => {
			const disk = new Map<string, JsonObject>()
			const collection = this.engine.collection('scenario')
			for (const id of await collection.idsUnlocked()) {
				try {
					const stored = await collection.readUnlocked(id)
					if (stored) disk.set(id, stored.data)
				}
				catch (error) {
					if (!(error instanceof PersistenceError)) throw error
				}
			}
			return disk
		})
		const found: { id: string; data: JsonObject }[] = []
		for (const working of this.resources.values()) if (working.kind === 'scenario') found.push({ id: working.id, data: working.data })
		for (const [id, data] of await this.diskScenarios) if (!this.resources.has(id)) found.push({ id, data })
		return found
	}

	/**
	 * 整批套用之後的名詞、Rule、Feature 和操作（這一批的版本優先），給公式和 Predicate 的名稱解析用；操作給決策表的操作欄和結果的輸出解析 `key`（D489 (2)）。
	 */
	private async worldResources(): Promise<readonly WorldResource[]> {
		const resources: WorldResource[] = []
		for (const working of this.resources.values()) if (working.kind === 'noun' || working.kind === 'rule' || working.kind === 'feature' || working.kind === OPERATION_RESOURCE_KIND) resources.push({ kind: working.kind, id: working.id, deleted: working.deleted, data: working.data })
		await this.engine.withReadLock(async () => {
			for (const kind of ['noun', 'rule', 'feature', OPERATION_RESOURCE_KIND] as const) {
				const collection = this.engine.collection(kind)
				for (const id of await collection.idsUnlocked()) {
					if (this.resources.has(id)) continue
					try {
						const stored = await collection.readUnlocked(id)
						if (stored) resources.push({ kind, id, deleted: stored.deleted, data: stored.data })
					}
					catch (error) {
						if (!(error instanceof PersistenceError)) throw error
					}
				}
			}
		})
		return resources
	}

	/** 這一批改到的 Lifecycle 不超過 {@link MAX_SEMANTIC_BATCH_LIFECYCLES} 份；在交給儲存引擎（跑 `define()`）之前檢查。 */
	checkLifecycleCount(): void {
		const touched = [...this.resources.values()].filter(working => working.kind === LIFECYCLE_RESOURCE_KIND && working.touched.length > 0)
		if (touched.length > MAX_SEMANTIC_BATCH_LIFECYCLES)
			throw invalid('The batch changes too many Lifecycles.', [{ code: 'semantic.batch_too_many_lifecycles', path: '/operations', message: `The batch creates or changes ${touched.length} Lifecycles; a batch changes at most ${MAX_SEMANTIC_BATCH_LIFECYCLES}, because each one is checked by the Lifecycle model check before it is written. Split it into several batches.` }])
	}

	/**
	 * 這一批建立或改寫（不是軟刪除、復原）的每一份 Lifecycle 的建議性檢查結果（D241）。寫入時的內容檢查已經跑過同一份模型的
	 * `define()`（依 digest 快取），這裡多跑的是 `verifyAssertions`。
	 */
	lifecycleDiagnostics(): readonly SemanticBatchDiagnostic[] {
		const result: SemanticBatchDiagnostic[] = []
		for (const working of this.resources.values()) {
			if (working.kind !== LIFECYCLE_RESOURCE_KIND || working.touched.length === 0 || working.lifecycle !== undefined) continue
			// 位置換成 key 檢視的名稱位置（D353）：回應給寫入 key 檢視的一方。
			const doc = lifecycleModelOf(working.data)?.doc
			const place = doc ? lifecycleKeyViewPath(doc) : (path: string) => path
			for (const finding of checkLifecycle(working.data).findings) result.push({ ...finding, path: place(finding.path), resource: { kind: LIFECYCLE_RESOURCE_KIND, id: working.id } })
		}
		return result
	}

	// ---- Rule 的位置 ----

	/**
	 * `place` 在 `parent` 底下對應的 `rank`（11 §2「`rank`」）：鄰居是同一個 Feature 底下沒有帶刪除標記、不是 `moving` 本身的 Rule，依
	 * `rank` 再依 ID 排序。鄰居同值或鍵用完時，把那些 Rule 和這一條一起重新配發等距的鍵（只改 `rank`，工具機械地改寫）。
	 */
	private async rankAt(index: number, parent: string, place: RulePlace, moving: string, path: string): Promise<string> {
		return this.placeAmong(index, { kind: 'rule', group: parent, siblings: await this.siblings(parent, moving) }, place, moving, path)
	}

	/**
	 * 新的或搬移的 Feature 在 `chapter` 這一組（`undefined` 是「未分章」）裡的 `rank`（11 §6「章」〔共識：D460〕，比照 Rule，{@link placeAmong}）。
	 */
	private async featureRankAt(index: number, chapter: string | undefined, place: RulePlace, moving: string, path: string): Promise<string> {
		return this.placeAmong(index, { kind: 'feature', group: chapter, siblings: await this.featureSiblings(chapter, moving) }, place, moving, path)
	}

	/**
	 * `update` 改寫存著的 Feature 時，它沒有合法的 `rank`（D460 之前寫的，或繞過服務的檔案）就配發一個，放在同一組最後：這種 Feature 可能同時有
	 * 別的要改（例如舊的 `mainScenario`），`move` 會先被內容檢查擋下，只有整份改寫修得好。呼叫端照舊不能自己給：寫了和存著的不同的 `rank` 時
	 * 不配發，由 `nodes.ts` 拒絕（`semantic.position_changed`）。
	 */
	private async missingFeatureRank(index: number, working: Working, input: Readonly<Record<string, unknown>>): Promise<SemanticPrepareOptions> {
		if (working.kind !== 'feature' || isRank(working.data.rank) || (Object.hasOwn(input, 'rank') && input.rank !== working.data.rank)) return {}
		const chapter = working.data[FEATURE_CHAPTER_FIELD]
		return { rank: await this.featureRankAt(index, typeof chapter === 'string' ? chapter : undefined, { last: true }, working.id, `/operations/${index}`) }
	}

	/** {@link rankAt}、{@link featureRankAt} 共用：`place` 在這一組兄弟之間的位置和 `rank`，必要時重新配發兄弟的鍵。 */
	private async placeAmong(index: number, group: Readonly<{ kind: 'rule' | 'feature'; group: string | undefined; siblings: readonly Readonly<{ id: string; rank: string | undefined }>[] }>, place: RulePlace, moving: string, path: string): Promise<string> {
		let siblings = group.siblings
		const parent = group.group ?? 'Ungrouped'
		const noun = group.kind === 'rule' ? 'Rule' : 'Feature'
		const container = group.kind === 'rule' ? `the Feature ${parent}` : group.group === undefined ? 'Ungrouped' : `the chapter ${parent}`
		let position: number
		if ('first' in place && place.first === true) position = 0
		else if ('last' in place && place.last === true) position = siblings.length
		else {
			const key = 'before' in place ? 'before' : 'after' in place ? 'after' : undefined
			const target = key === undefined ? undefined : (place as Record<string, unknown>)[key]
			if (key === undefined || typeof target !== 'string')
				throw invalid('place is first, last, before or after.', [{ code: 'semantic.invalid_value', path, message: `place is { first: true }, { last: true }, { before: <${noun} ID> } or { after: <${noun} ID> } (11 §2).` }])
			const at = siblings.findIndex(sibling => sibling.id === target)
			if (at < 0) {
				const alias = this.aliasOf.get(target)
				if (alias !== undefined && !this.resources.has(target)) throw invalid(`${alias} is used before the operation that creates it.`, [{ code: 'semantic.alias_used_before_create', path: `${path}/${key}`, message: `${alias} is created by a later operation of this batch; a place can name a Rule only after the operation that creates it.` }])
				throw invalid(`${target} is not a ${noun} of ${parent}.`, [{ code: 'semantic.invalid_place', path: `${path}/${key}`, message: group.kind === 'rule' ? `${target} is not a live Rule of the Feature ${parent}${target === moving ? ' other than the Rule being placed' : ''}; ${key} names a Rule of the same Feature that is not deleted (11 §2).` : `${target} is not a live Feature of ${container}${target === moving ? ' other than the Feature being placed' : ''}; ${key} names a Feature of the same chapter that is not deleted (11 §6, D460).` }])
			}
			position = key === 'before' ? at : at + 1
		}
		// 搬移時那條 Rule 原本的鍵（建立時沒有）：重新配發不要讓它拿回同一個鍵。
		const current = this.resources.get(moving)?.data.rank
		const avoid = typeof current === 'string' ? current : undefined
		const blocked = (ids: readonly string[]) => invalid(`This ${noun} cannot be placed there until ${ids.join(', ')} is valid.`, [{ code: 'semantic.invalid_place', path, message: `Placing this ${noun} there needs a new order key for ${ids.join(', ')}, whose stored content is not valid, so specdesk does not rewrite it. Fix that ${noun} first with an update (validate_change_set lists what is wrong), or place this one last.` }])
		const keyless = (sibling: Readonly<{ rank: string | undefined }> | undefined) => sibling !== undefined && !isRank(sibling.rank)
		// 鄰居存在但沒有合法的鍵，和沒有鄰居不同：`rankBetween` 分不出來，會配到整組最前面的鍵。這時整組重新配發。沒有鍵、內容也不合法的兄弟
		// 不能改寫，還是沒有鍵，讀取時排在最後（{@link compareRules}），等人修好內容時再配發：放在最後是排在所有有鍵的後面；指名要放在它後面時拒絕。
		if (keyless(siblings[position - 1]) || keyless(siblings[position])) {
			const stuck = await this.unwritable(index, group.kind, siblings.filter(keyless))
			const passed = siblings.slice(0, position).filter(sibling => stuck.has(sibling.id))
			if (passed.length > 0 && !('last' in place)) throw blocked(passed.map(sibling => sibling.id))
			siblings = siblings.filter(sibling => !stuck.has(sibling.id))
			position -= passed.length
		}
		const rank = keyless(siblings[position - 1]) || keyless(siblings[position]) ? undefined : rankBetween(siblings[position - 1]?.rank, siblings[position]?.rank)
		if (rank !== undefined) return rank
		// 重新配發：鄰居同值（並行插入之後）時只改那一段同值的 Rule（最少的檔案，減少和其他變更集的假衝突）；鍵用完、鄰居沒有合法的鍵，或
		// 那一段裡有內容不合法、不能改寫的時，整組重新配發（11 §2；設計提案 §1.5）。
		let plan = tieReassignment(siblings, position, avoid, avoid === undefined ? undefined : { id: moving, rank: avoid })
		if (plan === undefined || (await this.unwritable(index, group.kind, plan.changes)).size > 0) {
			// 不能改寫、又沒有鍵的不留在裡面：它當不了界線，讀取時照樣排在最後。沒有鍵的都排在最後，鄰居有這種的上面已經拿掉，所以位置不變。
			const stuck = await this.unwritable(index, group.kind, siblings)
			const placed = siblings.filter(sibling => !keyless(sibling) || !stuck.has(sibling.id))
			const fixed = new Set(placed.filter(sibling => stuck.has(sibling.id)).map(sibling => sibling.id))
			plan = reassignAround(placed, position, avoid, fixed)
			if (plan === undefined) throw blocked([...fixed])
		}
		const rewrites: { working: Working; rank: string }[] = []
		for (const change of plan.changes) {
			if (change.to === change.from) continue
			const working = this.resources.get(change.id) ?? await this.loadResource(change.id)
			if (!working) continue
			// D230、D286：衝突中的資源在 worktree 裡是目標分支的版本；工具改寫它會讓衝突被當成已解決、丟掉這個變更集自己的修改。工具不代替人
			// 決定衝突怎麼解，所以整批拒絕，帶不帶 revision 都一樣〔推得：D230、D286〕。
			if (this.conflicted.has(working.id))
				throw new SemanticBatchError('semantic.rank_conflicted', `Placing this ${noun} needs new order keys for a ${noun} that conflicts with the target branch; resolve that conflict first. Nothing was written.`, [{ code: 'semantic.rank_conflicted', path: `/operations/${index}`, message: `Placing this ${noun} needs new order keys for other ${noun}s of ${container} (its neighbours have the same key or none), including ${working.id}, which conflicts with the target branch. specdesk never resolves a conflict for you: resolve it first (accept the target version, or write your version on top of it with the target revision, D230), then place the ${noun} (D286).` }])
			if (working.lifecycle !== undefined)
				throw invalid(`The order keys need reassigning, which changes a ${noun} deleted or restored in this batch.`, [{ code: 'semantic.batch_conflicting_operations', path: `/operations/${index}`, message: `Placing this ${noun} reassigns the order keys of other ${noun}s of ${container}, including ${working.id}, which is ${working.lifecycle === 'delete' ? 'deleted' : 'restored'} earlier in this batch; place it in another batch (11 §2).` }])
			rewrites.push({ working, rank: change.to })
		}
		for (const { working, rank: next } of rewrites)
			this.commit(working, index, this.prepare(index, group.kind, working.data, working, { rank: next }, () => `/operations/${index}`).data, undefined, true)
		return plan.rank
	}

	/** 這些兄弟裡，除了 `rank` 以外內容也不合法、所以工具不能機械地改寫的（改寫會寫出不合法的內容）。 */
	private async unwritable(index: number, kind: 'rule' | 'feature', siblings: readonly Readonly<{ id: string }>[]): Promise<ReadonlySet<string>> {
		const found = new Set<string>()
		for (const { id } of siblings) {
			const working = this.resources.get(id) ?? await this.loadResource(id)
			if (!working) continue
			try { this.prepare(index, kind, working.data, working, { rank: rankBetween(undefined, undefined)! }, () => '') }
			catch (error) {
				if (!(error instanceof SemanticBatchError)) throw error
				found.add(id)
			}
		}
		return found
	}

	/**
	 * 同一組沒有帶刪除標記的 Feature（這一批的版本優先），不含 `excluding`，依 `rank` 再依 ID 排序。
	 * 組照有效的章算，和讀取一樣（`reads.ts` 的 `effectiveChapter`，D460 第 (4) 點）：`chapter` 指到清單裡沒有的章（例如被拿掉的章）時
	 * 屬於「未分章」那一組。章的清單是這一批到目前為止的版本（前面有 `chapters` 操作時用它）。
	 */
	private async featureSiblings(chapter: string | undefined, excluding: string): Promise<readonly Readonly<{ id: string; rank: string | undefined }>[]> {
		this.diskFeatures ??= await this.readDisk('feature')
		const chapters = await this.chapterIds()
		const effective = (value: unknown) => typeof value === 'string' && chapters.has(value) ? value : undefined
		const group = effective(chapter)
		const found = new Map<string, Readonly<{ id: string; rank: string | undefined }>>()
		const consider = (id: string, data: JsonObject, deleted: boolean) => {
			if (id === excluding || deleted || effective(data[FEATURE_CHAPTER_FIELD]) !== group) return
			found.set(id, { id, rank: typeof data.rank === 'string' ? data.rank : undefined })
		}
		for (const [id, stored] of this.diskFeatures) {
			if (!this.resources.has(id)) consider(id, stored.data, stored.deleted)
		}
		for (const working of this.resources.values()) {
			if (working.kind === 'feature') consider(working.id, working.data, working.deleted)
		}
		return [...found.values()].sort(compareRules)
	}

	/** 這一批到目前為止的章清單裡的章 ID：前面有 `chapters` 操作時是它寫的清單，否則是寫入前的檔案（D460）。 */
	private async chapterIds(): Promise<ReadonlySet<string>> {
		if (this.chapterList) return new Set(chaptersOf(this.chapterList.data).map(item => item.id))
		if (this.diskChapterIds) return this.diskChapterIds
		let stored: StoredDocument | undefined
		try { stored = this.engine.hasDocument(CHAPTERS_RESOURCE_KIND) ? await this.engine.readDocument(CHAPTERS_RESOURCE_KIND) : undefined }
		catch (error) {
			if (error instanceof PersistenceError) throw new SemanticBatchError('semantic.unreadable_resource', `semantic/chapters.json cannot be read (${error.code}); it was changed around the service.`, [])
			throw error
		}
		this.diskChapterIds = new Set(chaptersOf(stored?.data).map(item => item.id))
		return this.diskChapterIds
	}

	/** 同一個 Feature 底下沒有帶刪除標記的 Rule（這一批的版本優先），不含 `excluding`，依 `rank` 再依 ID 排序。 */
	private async siblings(parent: string, excluding: string): Promise<readonly Readonly<{ id: string; rank: string | undefined }>[]> {
		this.diskRules ??= await this.readDiskRules()
		const found = new Map<string, Readonly<{ id: string; rank: string | undefined }>>()
		const consider = (id: string, data: JsonObject, deleted: boolean) => {
			if (id === excluding || deleted || data[RULE_PARENT_FIELD] !== parent) return
			found.set(id, { id, rank: typeof data.rank === 'string' ? data.rank : undefined })
		}
		for (const [id, stored] of this.diskRules) {
			if (!this.resources.has(id)) consider(id, stored.data, stored.deleted)
		}
		for (const working of this.resources.values()) {
			if (working.kind === 'rule') consider(working.id, working.data, working.deleted)
		}
		return [...found.values()].sort(compareRules)
	}

	/** 磁碟上所有讀得懂的 Rule（包括已軟刪除的）；讀不懂的檔案略過，由 validate 標出（D110）。 */
	private async readDiskRules(): Promise<ReadonlyMap<string, StoredResource>> {
		return this.readDisk('rule')
	}

	/** 磁碟上一種集合所有讀得懂的資源（包括已軟刪除的）；讀不懂的檔案略過，由 validate 標出（D110）。 */
	private async readDisk(kind: 'rule' | 'feature'): Promise<ReadonlyMap<string, StoredResource>> {
		const rules = new Map<string, StoredResource>()
		await this.engine.withReadLock(async () => {
			const collection = this.engine.collection(kind)
			for (const id of await collection.idsUnlocked()) {
				try {
					const stored = await collection.readUnlocked(id)
					if (stored) rules.set(id, stored)
				}
				catch (error) {
					if (!(error instanceof PersistenceError)) throw error
				}
			}
		})
		return rules
	}

	// ---- 節點的查詢 ----

	/** 找出一個 ID：這一批的資源 → 磁碟上的資源。 */
	private async resolve(id: string, path: string): Promise<Working> {
		if (!isUuidV7(id)) throw invalid('An internal ID is a lowercase UUIDv7 or a tmp: alias.', [{ code: 'semantic.invalid_id', path, message: `${id} is not an internal ID (a lowercase UUIDv7, D57) or a tmp: alias of this batch.` }])
		const working = this.resources.get(id) ?? await this.loadResource(id)
		if (working) return working
		const alias = this.aliasOf.get(id)
		if (alias !== undefined) throw invalid(`${alias} is used before the operation that creates it.`, [{ code: 'semantic.alias_used_before_create', path, message: `${alias} is created by a later operation of this batch; an operation can act on a node only after the one that creates it (a relation may name it anywhere).` }])
		throw new SemanticBatchError('semantic.node_not_found', `${id} is not a semantic node in this change set.`, [{ code: 'semantic.node_not_found', path, message: `${id} is not a semantic node in this change set.` }])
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
			const working: Working = { kind, id, base: stored, data: stored.data, deleted: stored.deleted, touched: [], implicit: false, explicit: false }
			this.resources.set(id, working)
			return working
		}
		return undefined
	}

	// ---- 修改 ----

	/**
	 * 這個資源這一批還能改內容：沒有被軟刪除，這一批也沒有軟刪除或復原它。所屬的 Feature 已軟刪除的 Rule 照樣能改（D110：牽涉其他資源的
	 * 情況不擋寫入，11 §2〔推得：D58、D110〕）。
	 */
	private editable(working: Working, index: number): Working {
		const at = `/operations/${index}`
		if (working.lifecycle !== undefined)
			throw invalid('A resource deleted or restored in this batch cannot be changed in the same batch.', [{ code: 'semantic.batch_conflicting_operations', path: at, message: `The ${working.kind} ${working.id} is ${working.lifecycle}d earlier in this batch; change it in another batch.` }])
		if (working.deleted)
			throw new SemanticBatchError('semantic.resource_deleted', `The ${working.kind} is deleted.`, [{ code: 'semantic.resource_deleted', path: at, message: `The ${working.kind} ${working.id} is deleted; restore it first (in an earlier batch).` }])
		return working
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
		working.explicit = true
		working.lastFull = undefined
	}

	private prepare(index: number, kind: SemanticStoredKind, input: unknown, current: Working | undefined, options: SemanticPrepareOptions, map: (path: string) => string): ReturnType<typeof prepareSemanticData> {
		try {
			// Lifecycle：建立、整份取代用事先換好的元素格式（{@link Batch.prepareLifecycles}），診斷的位置換回 key 檢視；其他操作（`relate` 的
			// `derivedFrom`）改的是存放的元素格式。`define()` 由儲存引擎的內容檢查跑。
			if (kind === LIFECYCLE_RESOURCE_KIND) {
				const converted = this.lifecycleInputs.get(index)
				if (converted) return { data: converted.data as unknown as JsonObject, mapPath: converted.mapPath }
				const local = validateLifecycleElements(input)
				if (local.length > 0) throw new SemanticValidationError('The lifecycle is not valid.', local)
				return { data: input as JsonObject, mapPath: (path: string) => path }
			}
			// Scenario 新寫的例子表都經過 {@link Batch.scenarioKeyViews}（在那裡依欄的型別正規化）；走到這裡的例子表是已經存的內容（例如 `relate`），
			// 不再正規化，text 欄裡像十進位字串的值（D467）不會被改寫。
			const prepareOptions = kind === 'scenario' && options.exampleNumeric === undefined ? { ...options, exampleNumeric: () => false } : options
			return prepareSemanticData(kind, input, current && { id: current.id, data: current.data }, { ...prepareOptions, claims: this.claims })
		}
		catch (error) {
			if (!(error instanceof SemanticValidationError)) throw error
			const where = current ? `${current.kind} ${current.id}` : `new ${kind}`
			throw new SemanticBatchError('semantic.invalid_node', `Operation ${index} is refused: ${error.message} Nothing was written.`, error.diagnostics.map((item) => {
				const path = this.writtenPath(map(item.path))
				return path === `/operations/${index}` && item.path !== '' ? { ...item, path, message: `${item.message} (${where} at ${item.path})` } : { ...item, path }
			}))
		}
	}

	/**
	 * 操作的兩份清單列了同一個名詞時（{@link NOUN_CONFLICT_CODES}），訊息裡的名詞 ID 換成名稱：檢查只看得到 ID，而且用名稱寫的名詞這時還是配發的暫時 ID，作者認不得。讀不到名稱的維持原樣。
	 */
	async withNounNames(error: unknown, keys: ReadonlyMap<string, KeyReference>): Promise<unknown> {
		if (!(error instanceof SemanticBatchError) || !error.diagnostics.some(item => NOUN_CONFLICT_CODES.has(item.code))) return error
		const names = new Map([...keys.values()].map(entry => [entry.placeholder, entry.key]))
		const diagnostics: Diagnostic[] = []
		for (const item of error.diagnostics) {
			if (!NOUN_CONFLICT_CODES.has(item.code)) {
				diagnostics.push(item)
				continue
			}
			for (const [id] of item.message.matchAll(UUID_IN_TEXT)) {
				if (names.has(id)) continue
				const key = (await this.loadResource(id).catch(() => undefined))?.data.key ?? this.aliasOf.get(id)
				if (typeof key === 'string') names.set(id, key)
			}
			diagnostics.push({ ...item, message: item.message.replaceAll(UUID_IN_TEXT, id => names.get(id) ?? id) })
		}
		return new SemanticBatchError(error.code, error.message, diagnostics)
	}

	/** `implicit`：工具機械地改寫（見 {@link Working.implicit}），不算呼叫端的操作。 */
	private commit(working: Working, index: number, data: JsonObject, lastFull: Working['lastFull'], implicit = false): void {
		working.data = data
		working.touched.push(index)
		if (implicit) working.implicit = true
		else working.explicit = true
		working.lastFull = lastFull
	}
}

function invalid(message: string, diagnostics: readonly Diagnostic[]): SemanticBatchError {
	return new SemanticBatchError('semantic.invalid_batch', message, diagnostics)
}

function invalidNode(message: string, diagnostics: readonly Diagnostic[]): SemanticBatchError {
	return new SemanticBatchError('semantic.invalid_node', message, diagnostics)
}

/**
 * 決策表的例子（D440）的 key 檢視換成存放的形式：寫規則的 `key`（ASCII 小寫比對，同 D341）或 ID，換成這張表（這一批換好的版本）裡那條規則的 ID。
 * Rule 沒有決策表、或寫的不是這張表的規則時拒絕整批。
 */
function tableExampleId(value: unknown, table: unknown, path: string): string {
	const rules = isRecord(table) && Array.isArray(table.rules) ? table.rules.filter(isRecord) : undefined
	if (!rules) throw invalidNode('A decisionTableExample names a decision table rule, but its Rule has no decisionTable; nothing was written.', [{ code: 'semantic.invalid_value', path, message: `${RULE_DECISION_TABLE_EXAMPLE_FIELD} names the decision table rule the reading view shows as the example, but this Rule has no decisionTable; leave it out (D440).` }])
	const found = typeof value === 'string' ? rules.find(rule => rule.id === value || (typeof rule.key === 'string' && rule.key.toLowerCase() === value.toLowerCase())) : undefined
	if (found && typeof found.id === 'string') return found.id
	const keys = rules.map(rule => rule.key).filter((key): key is string => typeof key === 'string')
	throw invalidNode('A decisionTableExample does not name a rule of its decision table; nothing was written.', [{ code: 'semantic.invalid_value', path, message: `${JSON.stringify(value)} is not the key or ID of a rule of this Rule's decisionTable (${keys.join(', ')}); write one of those keys, or leave ${RULE_DECISION_TABLE_EXAMPLE_FIELD} out to show the first rule (D440).` }])
}
