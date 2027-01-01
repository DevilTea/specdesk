import type { ChangeSetState } from '../change-sets/store'
import type { ValidationDiagnostic } from '../derived-index/index'
import { diagnosticMatchKey, markPreExisting } from '../derived-index/validate'
import type { DecisionBind, DecisionBinding, DecisionFinding, DecisionKind } from '../reviews/decision-binding'
import { ACTIVE_REVIEW_STATES, REVIEW_THREAD_KIND } from '../reviews/threads'
import type { OutOfRangeView } from '../semantic/claim-evidence'
import type { CoverageReport } from '../semantic/coverage'
import { EFFECT_RESULT_CODES } from '../semantic/effect-results'
import { definitionPath } from '../semantic/expression-format'
import { NORMALIZATION_HINT_CODE } from '../semantic/normalization'
import { CLAIM_OUT_OF_RANGE } from '../semantic/state-claim-findings'
import type { HandoffExpansion } from './expansion'
import type { HandoffPinned, HandoffSource } from './pinned'
import type { KnownContradiction, WaiverEvaluator } from './waivers'

/**
 * 交接的 `readiness`、`unresolved` 和 `decisions[]`（W-03h1、P1-16；18 §2「輸出」，01 §3 的 G2 核心檢查，11 §7.4 的四種診斷，D265、
 * D276、D391、D393）。這裡只把已經算好的結果（`validate` 的診斷、覆蓋報告、留言串）依交接範圍分類，不重新檢查。正式交付的閘門在第 6 階段。
 *
 * | 來源 | 條件 | 列在 |
 * | --- | --- | --- |
 * | `validate` 的診斷，`kind` 是已知矛盾 | 在範圍內的 Feature、Rule、Scenario、Lifecycle 上（見下） | `blocking`（`knownContradiction`）；有效的豁免涵蓋時改列 `advisory`，帶 `waiver` |
 * | `validate` 的診斷，`kind` 是已知矛盾 | 在只因依賴展開才帶進來、由範圍外的 Rule 持有的決策表或公式上（見下，D411、D423） | 同上 |
 * | `validate` 的診斷，`kind` 是未完成、檢查沒有完成 | 同上 | `advisory` |
 * | `validate` 的診斷，`kind` 是檢查沒有完成 | 在依賴展開帶進來的決策表、公式、Predicate 自己的位置上，或展開的操作上（見下，D579 (3)） | `advisory` |
 * | 失效的關聯和其他的 `validate` error（B 級） | 在依賴展開帶進來的名詞上，或範圍外的 Rule 持有的展開的決策表、公式、Predicate 的位置上（見下，D486 (3)） | 同下兩列 |
 * | 探索性 assertion 的 FAIL（{@link EXPLORATORY_ASSERTION_CODE}，`kind` 是資訊） | 範圍內的 Lifecycle | `advisory`（`information`） |
 * | `validate` 的其他診斷，`kind` 是資訊 | 同上 | 不列（D276、D296） |
 * | 失效的關聯（{@link DANGLING_LINK_CODES}，error 或 warning） | 同上 | `blocking`（`danglingLink`）和 `unresolved.danglingLinks`（01 §3，D58、D110） |
 * | 其他的 `validate` error（merge 本來就會擋的：引用的種類不對、內容不合 schema…） | 同上 | `blocking`（`validationError`）和 `unresolved.validation`（D393） |
 * | 覆蓋缺口（`coverage.no_evidence`） | 範圍內的 Rule | 預設 `advisory`；Workspace 設定成擋 G2 時（報告的 `blocking`）是 `blocking`（D90、D264） |
 * | 覆蓋報告的診斷（例如 invariant 錨點沒有例子列） | 範圍內的 Rule | 照它的 `kind`，和上面相同 |
 * | 正規化的提示（{@link NORMALIZATION_HINT_CODE}，`kind` 是資訊） | 範圍內的 Rule | `advisory`（`information`，W-07、D402 第 5 點） |
 * | 還沒定案的留言串 | 錨定在 pin 的資源上（見下） | `unresolved.openThreads`；阻擋性的另外列在 `blocking`（`openBlockingThread`，D126） |
 *
 * - **範圍內的節點**：範圍內的 Feature、Rule、Scenario，加上整份帶進來的 Lifecycle（{@link HandoffExpansion.lifecycles}：錨點、決策表
 *   條件、`eventPath`、例子表狀態欄指到的，和當範圍的那一份；W-03h3、P1-25「`readiness` 的 Lifecycle 項目」）。Lifecycle 自己的診斷照
 *   四種分（18 §2.1，D265、D276）：必要 assertion 的 FAIL 是已知矛盾，列 `blocking`，有效的豁免涵蓋時改列 `advisory`（豁免綁的是模型
 *   行為投影的 digest，D278）；`define()` 的 warning（未完成）和預算用完（檢查沒有完成）列 `advisory`；模型不合法是 `validate` 的 error，
 *   照 D393 擋。探索性 assertion 的 FAIL 不算矛盾（D265），診斷的種類是資訊，但 P1-25 的驗收要它列進 `advisory`，所以單獨這一種照列，
 *   項目的 `kind` 是 `information`〔推得：D265、D276、D363〕；其他資訊（整合層 lint 的提示，D296）照舊不列。遞移展開的名詞和定義
 *   （D362）只帶內容，持有它們的範圍外 Rule 上的診斷不列（不展開那條 Rule 的其他內容），下四點除外。
 * - **依賴鏈上範圍外的決策表**（18 §2.1〔共識：D411〕；{@link expandedDefinitionPositions}）：只因依賴展開才帶進來、由範圍外的 Rule 持有的決策表，
 *   表上的已知矛盾（位置在那條 Rule 的 `decisionTable` 底下）照範圍內的表列進 `blocking`，有效的豁免涵蓋時改列 `advisory`。只算這張表上的
 *   已知矛盾和檢查沒有完成的（見下）：表的未完成，和那條 Rule 其他內容（公式、性質、錨點）上的診斷不列〔推得：D411〕。豁免記在錨定那條 Rule 的
 *   留言串上（11 §7.4），所以那條 Rule 上的留言串只算記錄了這張表的豁免的：`waive`，`finding` 在 `decisionTable` 底下；沒有寫
 *   `finding` 的（涵蓋只牽涉那條 Rule 自己的全部已知矛盾，可能和表無關）現在涵蓋表上的已知矛盾才算，
 *   失效之後（綁定的 digest 改了、表改好了）就不再列；寫了 `finding` 的失效之後照列，`inEffect` 是 false。它們也列進 `decisions[]`。那條 Rule 上開著的留言串、其他的 Decision 不算（它的其他內容不在這份交接裡）〔推得：D126、D411〕。
 * - **依賴鏈上範圍外的公式**（18 §2.1〔共識：D423〕）：比照上一點。只因依賴展開才帶進來、由範圍外的 Rule 持有的公式，在它自己的位置
 *   （`/expression/formulas/<ID>`）上的已知矛盾（例如 `formula.result_out_of_range`）列進 `blocking`，有效的豁免涵蓋時改列 `advisory`；
 *   那條 Rule 上的留言串照上一點的規則算（寫了 `finding` 的看它在不在這個位置上，沒寫的看現在涵蓋不涵蓋這裡的矛盾）。超出值域歸屬公式（D314）：
 *   公式自己的值域主張沒有找到反例、而範圍外展開的 Predicate 抽樣時碰到依賴的公式超出值域時，那筆 `formula.result_out_of_range` 報在 Predicate
 *   的位置（`/expression/predicates/<ID>`，`expression-sampling.ts`），也算，持有那個 Predicate 的 Rule 上的豁免照同樣的規則算；Predicate 位置上的
 *   其他診斷、性質和那條 Rule 沒有展開的公式不列〔推得：D423〕。同一條 Rule 同時持有展開的表和公式時，各個位置都算。
 * - **展開的操作上兩個 `effect` 不一致**（〔推得：D411、D423、D486 (3)、D495〕，建模擴充第 7 步）：依賴展開帶進來的操作（D463）上的 `effect.conflict`（位置在
 *   `/outcomes` 底下）比照上兩點列進 `blocking`，豁免記在那個操作的留言串上，照同樣的規則算。操作的其他診斷不列，檢查沒有完成的除外（下一點）。
 * - **展開的定義檢查沒有做完**（18 §2.1〔共識：D579 (3)〕；位置同 {@link expandedDefinitionErrorScope}）：決策表、公式、Predicate 自己的位置和展開的操作上，`kind` 是檢查沒有完成的診斷
 *   列進 `advisory`，包括操作的合成檢查和事件可不可用的檢查；未完成的不列（D411）。交接不等檢查：操作的結果選不選得到（D531）沒有算完時這裡少那一筆，不會少擋的項目（`context.ts` 的 `handoffClaims`）。
 * - **展開的定義上的 B 級 error**（18 §2.1〔共識：D486 (3)〕；{@link expandedDefinitionErrorScope}）：依賴展開帶進來的名詞（說明文字 `definition` 以外的位置，D486 (4)）和範圍外的 Rule 持有的
 *   展開的決策表、公式、Predicate（它們自己的位置）上的 `validate` error，照範圍內的節點列：失效的關聯（例如 `noun.defined_by_deleted`、`noun.set_of_missing`、
 *   `expression.reference_deleted`：指到已軟刪除的定義照 D110 擋）是 `danglingLink`，其他 error（例如 `noun.defined_by_type`、循環）是 `validationError`。
 *   B 級不能豁免（D472），所以這些項目不看留言串。項目屬於持有它的節點（名詞，或持有定義的 Rule），帶 `node`；不屬於節點的診斷（只有 `file`）不會在
 *   這些位置上（D483 (5)）。已知矛盾、未完成和檢查沒有完成照上面幾點。名詞的說明文字裡的引用照 18 §2.1 只列參照，指到已軟刪除的資源不擋（merge 時照
 *   D110 警告），所以名詞看型別、`definedBy`、集合的 `of`、名稱這些影響值算不算得出來的位置，不看 `/definition`〔共識：D486 (4)〕。
 * - **留言串**（27 §3，D126；D387、D391、D394）：錨定在 `pinned.resources` 的資源上（例子列的錨點算它的 Scenario）。算進來的有三種
 *   （{@link countsInHandoff}）：在長期分支的內容上開的（`changeSetId` 是 null）、屬於已經 merge、來源的 commit 包含那次 merge 的變更集的（內容在來源上，
 *   D394），以及來源是變更集（預覽）時屬於那個變更集的。屬於被放棄的、或別的還開著的變更集的不算：談的內容不在長期分支上。只看一般的留言串
 *   （`review`），狀態 `open`、`ready`。
 * - **`decisions[]`**（18 §2，D76、D391、D394）：錨定在同一批資源上、照同一條規則算進來的留言串記錄的 Decision，不分資料庫或歸檔；標記刪除的
 *   （內容是空的）不列，有種類的例外（見下）。
 * - **豁免**（W-03h2；11 §7.4、18 §2〔共識：D265、D278、D329〕）：算進來的留言串記錄的 `waive` Decision 現在涵蓋某個已知矛盾時
 *   （`waivers.ts`：綁定的 digest 都沒變、矛盾牽涉的節點都在綁定裡、`finding` 相同），那一項不擋：從 `blocking` 改列 `advisory`，
 *   `waiver` 是那個 Decision 的留言串 ID〔判讀：18 §2 的 `waiver?` 欄位掛在被豁免的那一項上〕。好幾份都涵蓋時取留言串 ID 最小的。
 *   有種類的 Decision 在 `decisions[]` 另外帶 `kind`、`binds`、`finding` 和 `inEffect`（現在還有沒有效力）；說明被標記刪除時種類、綁定和
 *   效力不變（D298），所以照樣列，`text` 是空的。沒有給 {@link ReadinessInput.waivers} 時有種類的 Decision 一律當成沒有效力
 *   （依賴鏈上範圍外的決策表和公式那兩點：那條 Rule 上沒有寫 `finding` 的豁免這時不算進來）。
 * - **其他的 `validate` error**（D393）：範圍內節點上 `error` 等級、不屬於四種、也不是失效關聯的診斷，merge 時本來就會擋（22 §3），
 *   正常流程進不了長期分支，只有繞過 specdesk 直接改檔案才會出現；擋 G2。`warning` 不擋 merge，這裡也不列。
 * - **base 上就有的項目**（18 §2〔共識：D459〕；{@link ReadinessInput.base}）：來源是變更集（預覽）時，由 `validate` 的診斷和覆蓋報告（缺口和
 *   發現）來的每一項，和變更集的 base 上同一組檢查的結果比，base 上就有的標 `preExisting`。比對規則和 `validate_change_set` 相同
 *   （{@link markPreExisting}）：診斷比等級、診斷碼、檔案、位置、節點和目標（{@link diagnosticMatchKey}），覆蓋報告比診斷碼、節點、位置和
 *   目標；都不比訊息，同樣的有幾筆就最多標幾筆。逐筆比的是來源的全部診斷（和 validate 同一份、同一個順序），所以兩邊標的是同樣的診斷。
 *   `unresolved.danglingLinks`、`validation` 的對應項目一起標。阻擋和建議的分法、豁免都不變；開著的阻擋性留言串不標。`readiness.base` 是
 *   比對的 commit，base 讀不到時是 null、都不標；來源是長期分支時沒有 `base`。
 */

export type ReadinessEntryKind = 'knownContradiction' | 'unfinished' | 'checkIncomplete' | 'coverageGap' | 'openBlockingThread' | 'danglingLink' | 'validationError' | 'information'

/** assertion 的 FAIL（`lifecycle-check.ts`）：必要的 `kind` 是已知矛盾，探索性的是資訊。 */
export const EXPLORATORY_ASSERTION_CODE = 'lifecycle.assertion_failed'

/**
 * `readiness` 一項的位置（18 §2：`{ code, path, node?, file? }`，D483 (5)）：屬於節點的項目帶 `node`；不屬於節點的（例如
 * {@link SETTINGS_UNREADABLE_CODE}）帶 `file`、不帶 `node`，和 validate 對非節點檔案的診斷同一個慣例。豁免綁節點，沒有 `node` 的項目不能豁免。
 */
export type ReadinessFinding = Readonly<{ code: string; path: string; node?: string; file?: string }>

/**
 * 交接來源上的 Workspace 設定讀不到或不合法，覆蓋缺口照預設處理的提醒（D483 (4)）。只有取用材料照這樣：正式交付（第 6 階段）遇到這一項要拒絕，不能因為 `blocking` 是空的就放行（D578 (1)）。項目的 `kind` 是檢查沒有完成（照設定擋 G2 的檢查沒有做），列
 * `advisory`；不屬於節點，`finding` 帶 `file: 'workspace.json'`、不帶 `node`（D483 (5)），`path` 是那個設定。
 */
export const SETTINGS_UNREADABLE_CODE = 'handoff.settings_unreadable'

/** `readiness` 的一項（18 §2：`finding { code, node, path }`、`waiver?`）。`waiver`：豁免這個已知矛盾的 Decision（留言串 ID），只出現在 `advisory`。 */
export type ReadinessEntry = Readonly<{
	kind: ReadinessEntryKind
	finding: ReadinessFinding
	message: string
	target?: string
	/** 沒有給的名詞或欄位的 `key`（讀到沒有的值的提醒，D498 (1)）。 */
	missing?: string
	/** 取第一筆時一筆符合的都沒有的清單（D498 (2)）；這時沒有 `missing`。 */
	unmatched?: string
	/** 檢查主張時確定走到的不合型別，和怎麼走到（17 §9.2）；有效的豁免涵蓋時也帶。 */
	reached?: OutOfRangeView
	thread?: string
	/** 變更集的 base 上就有同樣的項目（D459），不是這個變更集造成的。 */
	preExisting?: true
	waiver?: string
}>

/** `base`：比對 `preExisting` 的 commit（D459）；來源是變更集、base 讀不到時是 null；來源是長期分支時沒有。 */
export type HandoffReadiness = Readonly<{ blocking: readonly ReadinessEntry[]; advisory: readonly ReadinessEntry[]; base?: string | null }>

export type HandoffThreadAnchor = Readonly<{ node: string; row?: string }> | Readonly<{ resourceId: string }>

/** 一個留言串在交接裡要看的部分（資料庫和歸檔的都換成這個形狀）。 */
export type HandoffThread = Readonly<{
	id: string
	kind: string
	anchor: HandoffThreadAnchor
	state: string
	blocking: boolean
	changeSetId: string | null
	/** 留言串所屬變更集現在的狀態（`changeSetId` 不是 null 時）；沒給的當成不在長期分支上（和被放棄的一樣不算，D391）。 */
	changeSetState?: ChangeSetState
	/** 已經 merge 的變更集：來源有沒有包含那次 merge 的 commit（D394）。沒給的當成沒有。 */
	mergeInSource?: boolean
	/** 記錄的 Decision；`text` 是空字串表示說明被標記刪除（只有有種類的 Decision 會這樣帶進來，D298）。 */
	decision?: Readonly<{ text: string; recordedAt: string; binding?: DecisionBinding }>
}>

export type HandoffOpenThread = Readonly<{ ref: string; anchor: HandoffThreadAnchor; state: string; blocking: boolean; changeSetId: string | null }>
export type HandoffDanglingLink = Readonly<{ code: string; node: string; path: string; target?: string; message: string; preExisting?: true }>
export type HandoffValidationFinding = Readonly<{ level: 'error'; code: string; node: string; path: string; target?: string; message: string; preExisting?: true }>
export type HandoffUnresolved = Readonly<{ openThreads: readonly HandoffOpenThread[]; danglingLinks: readonly HandoffDanglingLink[]; validation: readonly HandoffValidationFinding[] }>

export type HandoffDecision = Readonly<{
	ref: string
	anchor: HandoffThreadAnchor
	text: string
	recordedAt: string
	changeSetId: string | null
	/** 有種類的 Decision（W-03h2，11 §7.4）：種類、綁定的節點和 digest、豁免的那一個矛盾，以及現在還有沒有效力。 */
	kind?: DecisionKind
	binds?: readonly DecisionBind[]
	finding?: DecisionFinding
	inEffect?: boolean
}>

/**
 * 失效的關聯（01 §3：沒有失效的關聯，也沒有指向已軟刪除資源的關聯；也包括錨點、決策表條件、`eventPath` 和例子表的目標，D58、D110）：
 * 目標不存在或已經軟刪除。目標存在但種類不對的（`…_kind`）不是失效的關聯，照其他的 `validate` error 算（D393）。
 */
export const DANGLING_LINK_CODES: ReadonlySet<string> = new Set([
	'validation.target_missing',
	'validation.target_deleted',
	'anchor.lifecycle_missing',
	'anchor.lifecycle_deleted',
	'anchor.event_missing',
	'anchor.state_missing',
	'anchor.predicate_missing',
	'anchor.predicate_deleted',
	'anchor.field_missing',
	'decision_table.lifecycle_missing',
	'decision_table.lifecycle_deleted',
	'decision_table.member_missing',
	'decision_table.state_missing',
	'decision_table.source_missing',
	'decision_table.source_deleted',
	'event_path.lifecycle_missing',
	'event_path.lifecycle_deleted',
	'event_path.event_missing',
	'example.column_missing',
	'example.column_deleted',
	'example.lifecycle_missing',
	'example.lifecycle_deleted',
	'example.member_missing',
	'example.state_missing',
	'expression.reference_missing',
	'expression.reference_deleted',
	'noun.defined_by_missing',
	'noun.defined_by_deleted',
	'noun.set_of_missing',
	'noun.set_of_deleted',
	'noun.ref_missing',
	'noun.ref_deleted',
	'noun.field_noun_missing',
	'noun.field_noun_deleted',
	// 操作（D463、D489）：錨點指到的操作和結果，展開的操作的 `events` 指到的 Lifecycle 和事件（`creates` 走 `validation.target_*`）。`events`、`creates` 是操作定義的
	// 結構欄位，不是 D486 (4) 的說明文字，指到已軟刪除的 Lifecycle 也擋（D472 (F)、D110）。
	'anchor.operation_missing',
	'anchor.operation_deleted',
	'anchor.outcome_missing',
	// 決策表的結果的輸出（D489 (2)）：值是那一列的操作已經沒有的結果，和錨點的 `outcome` 一樣是失效的關聯。
	'decision_table.outcome_missing',
	'operation.event_lifecycle_missing',
	'operation.event_lifecycle_deleted',
	'operation.event_missing',
])

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

const READINESS_NODE_KINDS: ReadonlySet<string> = new Set(['feature', 'rule', 'scenario'])

/** Rule 的決策表在檔案裡的位置（`decision-table-check.ts` 的診斷都在它底下）。 */
const DECISION_TABLE_PATH = '/decisionTable'
/** 超出值域的已知矛盾（`expression-sampling.ts`）：歸屬公式（D314），也可能報在發現它的 Predicate 的位置上。 */
const FORMULA_OUT_OF_RANGE_CODE = 'formula.result_out_of_range'

/** 操作的結果（`operation.ts`）和它的 `effect` 的已知矛盾：同一個結果的兩個不一致（`operation-conclusions.ts`，D464 (2)、D495），操作後的值不合型別、ref 指不到（`effect-results.ts`，D519）；系統自己挑的值挑不到（`choice-checks.ts`，D524）。 */
const OUTCOMES_PATH = '/outcomes'
const OUTCOME_CODES: readonly string[] = ['effect.conflict', ...EFFECT_RESULT_CODES, 'operation.choice_impossible', CLAIM_OUT_OF_RANGE]

/** 範圍外的 Rule 檔案裡要算已知矛盾的一個位置：`path` 本身或底下；有 `codes` 時只算這些診斷碼。 */
export type ExpandedPosition = Readonly<{ path: string; codes?: readonly string[] }>

/**
 * 只因依賴展開才帶進來的定義（D362）裡，由範圍外的 Rule 持有的決策表（D411）、公式和 Predicate（D423）：持有它們的 Rule 的 ID → 那條 Rule 檔案裡
 * 要算的位置（依字碼排序）。決策表和公式的位置上的已知矛盾都算；Predicate 的位置上只算歸屬公式的超出值域。展開的操作（D463）是操作的 ID → `/outcomes` 上的
 * `effect.conflict`（D495）、`effect.result_out_of_range`、`effect.ref_target_missing`（D519）、`operation.choice_impossible`（D524）和檢查主張時走到的不合型別 `claim.out_of_range_reached`（17 §5.4「照舊擋 G2」）。這些位置上的已知矛盾擋交接，記在這些 Rule、操作上的豁免算進來。
 */
export function expandedDefinitionPositions(expansion: Pick<HandoffExpansion, 'nodes' | 'definitions'>): ReadonlyMap<string, readonly ExpandedPosition[]> {
	const inScope = new Set(expansion.nodes.map(node => node.id))
	const positions = new Map<string, Map<string, ExpandedPosition>>()
	for (const definition of expansion.definitions) {
		// 展開的操作（D463）：`effect` 的已知矛盾和挑不到的（位置在 `/outcomes` 底下）〔推得：D411、D423、D486 (3)、D495、D519、D524〕。
		if (definition.kind === 'operation' && !inScope.has(definition.id)) {
			positions.set(definition.id, (positions.get(definition.id) ?? new Map()).set(OUTCOMES_PATH, { path: OUTCOMES_PATH, codes: OUTCOME_CODES }))
			continue
		}
		if (definition.holder === undefined || inScope.has(definition.holder)) continue
		const at: ExpandedPosition | undefined = definition.kind === 'decisionTable'
			? { path: DECISION_TABLE_PATH }
			: definition.kind === 'formula'
				? { path: definitionPath('formula', definition.id) }
				: definition.kind === 'predicate' ? { path: definitionPath('predicate', definition.id), codes: [FORMULA_OUT_OF_RANGE_CODE] } : undefined
		if (at === undefined) continue
		positions.set(definition.holder, (positions.get(definition.holder) ?? new Map()).set(at.path, at))
	}
	return new Map([...positions].sort(([a], [b]) => compareCodeUnits(a, b)).map(([holder, at]) => [holder, [...at.values()].sort((a, b) => compareCodeUnits(a.path, b.path))]))
}

/**
 * 依賴展開帶進來的定義上要算 B 級 error 的範圍（D486 (3)）：範圍外的名詞 → null（說明文字 {@link NOUN_DEFINITION_TEXT_PATH} 以外都算，D486 (4)）；範圍外的 Rule 持有的決策表、公式、
 * Predicate → 那條 Rule 檔案裡它們自己的位置（不限診斷碼）。
 */
/** 名詞的說明文字（片段陣列）：裡面的引用只列參照，不是值的依賴（18 §2.1，D486 (4)）。 */
const NOUN_DEFINITION_TEXT_PATH = '/definition'

export function expandedDefinitionErrorScope(expansion: Pick<HandoffExpansion, 'nodes' | 'definitions'>): ReadonlyMap<string, readonly string[] | null> {
	const inScope = new Set(expansion.nodes.map(node => node.id))
	const scope = new Map<string, Set<string> | null>()
	for (const definition of expansion.definitions) {
		// 名詞和操作（D463）：範圍外的整個資源都算。
		if (definition.kind === 'noun' || definition.kind === 'operation') {
			if (!inScope.has(definition.id)) scope.set(definition.id, null)
			continue
		}
		if (definition.holder === undefined || inScope.has(definition.holder)) continue
		const path = definition.kind === 'decisionTable' ? DECISION_TABLE_PATH : definitionPath(definition.kind, definition.id)
		const paths = scope.get(definition.holder)
		if (paths === null) continue
		scope.set(definition.holder, (paths ?? new Set()).add(path))
	}
	return new Map([...scope].map(([node, paths]) => [node, paths === null ? null : [...paths].sort(compareCodeUnits)]))
}

/** 持有依賴鏈上範圍外的決策表、公式或 Predicate 的 Rule，和展開的操作的 ID，依字碼排序（{@link expandedDefinitionPositions}）。 */
export function expandedDefinitionHolders(expansion: Pick<HandoffExpansion, 'nodes' | 'definitions'>): readonly string[] {
	return [...expandedDefinitionPositions(expansion).keys()]
}

/**
 * 留言串（和它記錄的 Decision）算不算進這份交接（D387、D391、D394）：在長期分支內容上開的、屬於已經 merge 而且來源包含那次 merge 的
 * 變更集的，以及來源變更集自己的。被放棄的、別的還開著的變更集的不算；merge 進別條長期分支、來源還沒有那些內容的也不算。
 */
export function countsInHandoff(thread: Pick<HandoffThread, 'changeSetId' | 'changeSetState' | 'mergeInSource'>, source: HandoffSource): boolean {
	if (thread.changeSetId === null || (thread.changeSetState === 'merged' && thread.mergeInSource === true)) return true
	return 'changeSetId' in source && thread.changeSetId === source.changeSetId
}

export function anchorId(anchor: HandoffThreadAnchor): string {
	return 'node' in anchor ? anchor.node : anchor.resourceId
}

/** 留言串可以錨定的 ID：`pinned.resources` 裡的資源（例子列算它的 Scenario，Scenario 本來就在裡面）。 */
export function handoffAnchorIds(pinned: Pick<HandoffPinned, 'resources'>): readonly string[] {
	return [...new Set(pinned.resources.filter(resource => resource.holder === undefined).map(resource => resource.ref))].sort(compareCodeUnits)
}

/** 變更集的 base 上同一組檢查的結果（D459）。 */
export type ReadinessBase = Readonly<{
	commit: string
	/** base 上的 `validateDerivedIndex` 的結果。 */
	diagnostics: readonly ValidationDiagnostic[]
	/** base 上用同樣的參數算的覆蓋。 */
	coverage: Pick<CoverageReport, 'gaps' | 'findings'>
	/** 來源的每一筆診斷在 base 上是不是就有（`preExistingIn`，D483 (2)、D505），和 {@link ReadinessInput.diagnostics} 一一對應；沒給時照位置比。 */
	preExisting?: readonly boolean[]
}>

type CoverageMatch = Readonly<{ code: string; node: string; path: string; target?: string }>

/** 覆蓋報告的缺口和發現，依報告的順序（缺口的位置是 `/`，和 `readiness` 的 `finding.path` 相同）。 */
function coverageMatches(coverage: Pick<CoverageReport, 'gaps' | 'findings'>): readonly CoverageMatch[] {
	return [
		// 操作的結果目標的缺口用結果 ID 代替位置比（D483 (2)：和例子列換成列 ID 再比一樣；診斷本身的 path 不變）。
		...coverage.gaps.map(gap => ({ code: gap.code, node: gap.nodeId, path: gap.nodeKind === 'operation' && gap.target !== undefined ? `/outcomes/${gap.target}` : gap.path ?? '/' })),
		...coverage.findings.map(finding => ({ code: finding.code, node: finding.nodeId, path: finding.path, ...(finding.target === undefined ? {} : { target: finding.target }) })),
	]
}

/** 覆蓋報告來的項目的比對鍵（D459）：診斷碼、節點、位置和目標，不比訊息。 */
function coverageMatchKey(item: CoverageMatch): string {
	return [item.code, item.node, item.path, item.target ?? ''].join('\u0000')
}

export type ReadinessInput = Readonly<{
	source: HandoffSource
	expansion: HandoffExpansion
	pinned: Pick<HandoffPinned, 'resources'>
	/** `validateDerivedIndex` 的結果。 */
	diagnostics: readonly ValidationDiagnostic[]
	/**
	 * 來源上的 Workspace 設定讀不到或不合法（D483 (4)）：覆蓋缺口照預設列 `advisory`，另外多一項 {@link SETTINGS_UNREADABLE_CODE} 提醒；值是讀到的
	 * 狀態（`readAt` 的 `state`，例如 `invalid`）。設定不合法本身由 validate 在 merge 擋。
	 */
	settingsUnreadable?: string
	coverage: Pick<CoverageReport, 'gaps' | 'findings'>
	/** 範圍內的 Rule 錨定的操作（D492 (2)）：它們的結果目標的缺口和沒有查完的提醒（`coverage.gaps`、`coverage.findings` 裡節點是操作的）照範圍內的算。 */
	scopeOperations?: ReadonlySet<string>
	/** 錨定在 {@link handoffAnchorIds} 和 {@link expandedDefinitionHolders} 上的留言串（多給的會略過）。 */
	threads: readonly HandoffThread[]
	/** 判斷豁免的效力（W-03h2，`waivers.ts`），和來源現在全部的已知矛盾（範圍外的也給：`inEffect` 要看那個矛盾還在不在）。 */
	waivers?: Readonly<{ evaluator: WaiverEvaluator; contradictions: readonly KnownContradiction[] }>
	/**
	 * 來源是變更集時：base 上同一組檢查的結果，標出 `preExisting`（D459）；base 讀不到時是 null（不標，`readiness.base` 是 null）。來源是
	 * 長期分支時不給（`readiness` 沒有 `base`）。
	 */
	base?: ReadinessBase | null
}>

export type HandoffReadinessResult = Readonly<{ readiness: HandoffReadiness; unresolved: HandoffUnresolved; decisions: readonly HandoffDecision[] }>

export function computeHandoffReadiness(input: ReadinessInput): HandoffReadinessResult {
	const lifecycles = new Set(input.expansion.lifecycles.map(lifecycle => lifecycle.id))
	const inScope = new Set([...input.expansion.nodes.filter(node => READINESS_NODE_KINDS.has(node.kind)).map(node => node.id), ...lifecycles])
	const blocking: ReadinessEntry[] = []
	const advisory: ReadinessEntry[] = []
	// base 上就有的（D459）：逐筆比來源的全部診斷和覆蓋報告，和 validate 標的是同樣的診斷。
	const base = input.base ?? undefined
	const diagnosticsBefore = base ? base.preExisting ?? markPreExisting(input.diagnostics, base.diagnostics, diagnosticMatchKey) : []
	const coverageBefore = base ? markPreExisting(coverageMatches(input.coverage), coverageMatches(base.coverage), coverageMatchKey) : []
	const marked = (before: boolean | undefined) => before === true ? { preExisting: true as const } : {}
	const danglingLinks: HandoffDanglingLink[] = []
	if (input.settingsUnreadable !== undefined) advisory.push({ kind: 'checkIncomplete', finding: { code: SETTINGS_UNREADABLE_CODE, file: 'workspace.json', path: '/handoff/blockingCoverageGaps' }, message: `The Workspace settings of this source cannot be read (${input.settingsUnreadable}), so which coverage gaps the team wants to block the handoff (handoff.blockingCoverageGaps) is not known: they are listed as advisory here, and a formal handoff from this source is refused until the settings are fixed (20 §2, D483 (4), D578). Fix them through a change set; invalid settings also block the merge.` })
	const validation: HandoffValidationFinding[] = []
	const seen = new Set<string>()
	// 只合併完全一樣的（同一筆診斷從兩條路進來）：同一個位置上的兩筆不同發現（一張表的兩個缺口）訊息不同，各算一筆。
	const once = (kind: string, code: string, node: string, path: string, target: string | undefined, message: string) => {
		const key = JSON.stringify([kind, code, node, path, target ?? null, message])
		if (seen.has(key)) return false
		seen.add(key)
		return true
	}
	const anchors = new Set(handoffAnchorIds(input.pinned))
	// 依賴鏈上範圍外的決策表（D411）和公式（D423）：持有它的 Rule 上只算記錄了這些位置上的豁免的留言串（見檔頭）。
	const positions = expandedDefinitionPositions(input.expansion)
	const onExpanded = (node: string, path: string, code: string): boolean => positions.get(node)?.some(at => (path === at.path || path.startsWith(`${at.path}/`)) && (at.codes === undefined || at.codes.includes(code))) === true
	// 展開的定義上的 B 級 error（D486 (3)、(4)）和檢查沒有完成的（D579 (3)）：名詞算說明文字以外的位置，範圍外的 Rule 只算展開的定義自己的位置。
	const errorScope = expandedDefinitionErrorScope(input.expansion)
	const under = (path: string, at: string) => path === at || path.startsWith(`${at}/`)
	const onExpandedDefinition = (node: string, path: string): boolean => {
		if (!errorScope.has(node)) return false
		const paths = errorScope.get(node)
		return paths === null ? !under(path, NOUN_DEFINITION_TEXT_PATH) : paths!.some(at => under(path, at))
	}
	const expandedContradictions = input.diagnostics.flatMap(diagnostic => diagnostic.kind === 'knownContradiction' && diagnostic.node !== undefined && onExpanded(diagnostic.node, diagnostic.path, diagnostic.code) ? [{ code: diagnostic.code, node: diagnostic.node, path: diagnostic.path }] : [])
	const waivesExpanded = (thread: HandoffThread): boolean => {
		const binding = thread.decision?.binding
		if (binding?.kind !== 'waive') return false
		const holder = anchorId(thread.anchor)
		if (binding.finding) return binding.finding.node === holder && onExpanded(holder, binding.finding.path, binding.finding.code)
		// 沒有寫 `finding` 的豁免涵蓋「只牽涉那條 Rule 自己的全部已知矛盾」，可能和展開的定義無關：現在涵蓋這些位置上的矛盾才算。
		return input.waivers !== undefined && expandedContradictions.some(finding => finding.node === holder && input.waivers!.evaluator.covers(binding, finding))
	}
	const counted = [...input.threads]
		.sort((a, b) => compareCodeUnits(a.id, b.id))
		.filter(thread => (anchors.has(anchorId(thread.anchor)) || (positions.has(anchorId(thread.anchor)) && waivesExpanded(thread))) && countsInHandoff(thread, input.source))
	// 豁免（W-03h2）：算進來的留言串記錄的 `waive` Decision，依留言串 ID。
	const waives = input.waivers ? counted.flatMap(thread => thread.decision?.binding?.kind === 'waive' ? [{ id: thread.id, binding: thread.decision.binding }] : []) : []
	// 豁免綁節點（11 §7.4）：沒有 `node` 的項目不能豁免。
	const waiverOf = (finding: ReadinessFinding): string | undefined => {
		const node = finding.node
		return node === undefined ? undefined : waives.find(waive => input.waivers!.evaluator.covers(waive.binding, { code: finding.code, node, path: finding.path }))?.id
	}
	const classify = (kind: string | undefined, entry: Omit<ReadinessEntry, 'kind'>) => {
		if (kind !== 'knownContradiction' && kind !== 'unfinished' && kind !== 'checkIncomplete') return
		if (!once(kind, entry.finding.code, entry.finding.node ?? `file:${entry.finding.file ?? ''}`, entry.finding.path, entry.target, entry.message)) return
		const waiver = kind === 'knownContradiction' ? waiverOf(entry.finding) : undefined
		if (waiver !== undefined) advisory.push({ kind, ...entry, waiver })
		else (kind === 'knownContradiction' ? blocking : advisory).push({ kind, ...entry })
	}

	for (const [position, diagnostic] of input.diagnostics.entries()) {
		if (diagnostic.node === undefined) continue
		const finding = { code: diagnostic.code, node: diagnostic.node, path: diagnostic.path }
		const extra = { ...(diagnostic.target === undefined ? {} : { target: diagnostic.target }), ...(diagnostic.missing === undefined ? {} : { missing: diagnostic.missing }), ...(diagnostic.unmatched === undefined ? {} : { unmatched: diagnostic.unmatched }), ...(diagnostic.reached === undefined ? {} : { reached: diagnostic.reached }), ...marked(diagnosticsBefore[position]) }
		if (!inScope.has(diagnostic.node)) {
			// 依賴鏈上範圍外的決策表和公式：只算它們自己位置上的已知矛盾（D411、D423）。
			if (diagnostic.kind === 'knownContradiction' && onExpanded(diagnostic.node, diagnostic.path, diagnostic.code)) classify(diagnostic.kind, { finding, message: diagnostic.message, ...extra })
			// 依賴帶進來的定義自己位置上檢查沒有做完的列成建議（D579 (3)）；未完成的不列（D411）。
			if (diagnostic.kind === 'checkIncomplete' && onExpandedDefinition(diagnostic.node, diagnostic.path)) classify(diagnostic.kind, { finding, message: diagnostic.message, ...extra })
			// 展開的名詞和定義上的失效關聯、B 級 error（D486 (3)）：照下面範圍內的規則。
			if (diagnostic.kind !== undefined || !onExpandedDefinition(diagnostic.node, diagnostic.path)) continue
		}
		if (DANGLING_LINK_CODES.has(diagnostic.code) && diagnostic.level !== 'advisory') {
			if (!once('danglingLink', diagnostic.code, diagnostic.node, diagnostic.path, diagnostic.target, diagnostic.message)) continue
			blocking.push({ kind: 'danglingLink', finding, message: diagnostic.message, ...extra })
			danglingLinks.push({ ...finding, ...extra, message: diagnostic.message })
			continue
		}
		if (diagnostic.kind !== undefined) {
			// 探索性 assertion 的 FAIL：種類是資訊，單獨這一種列進 `advisory`（見檔頭）。
			if (diagnostic.kind === 'information' && diagnostic.code === EXPLORATORY_ASSERTION_CODE && lifecycles.has(diagnostic.node)) {
				if (once('information', diagnostic.code, diagnostic.node, diagnostic.path, diagnostic.target, diagnostic.message)) advisory.push({ kind: 'information', finding, message: diagnostic.message, ...extra })
				continue
			}
			classify(diagnostic.kind, { finding, message: diagnostic.message, ...extra })
			continue
		}
		if (diagnostic.level !== 'error' || !once('validationError', diagnostic.code, diagnostic.node, diagnostic.path, diagnostic.target, diagnostic.message)) continue
		blocking.push({ kind: 'validationError', finding, message: diagnostic.message, ...extra })
		validation.push({ level: 'error', ...finding, ...extra, message: diagnostic.message })
	}

	for (const [position, gap] of input.coverage.gaps.entries()) {
		const at = gap.path ?? '/'
		if (!(inScope.has(gap.nodeId) || (gap.nodeKind === 'operation' && input.scopeOperations?.has(gap.nodeId) === true)) || !once('coverageGap', gap.code, gap.nodeId, at, undefined, gap.message)) continue
		;(gap.blocking ? blocking : advisory).push({ kind: 'coverageGap', finding: { code: gap.code, node: gap.nodeId, path: at }, message: gap.message, ...marked(coverageBefore[position]) })
	}
	for (const [position, finding] of input.coverage.findings.entries()) {
		if (!(inScope.has(finding.nodeId) || (finding.nodeKind === 'operation' && input.scopeOperations?.has(finding.nodeId) === true))) continue
		const before = marked(coverageBefore[input.coverage.gaps.length + position])
		// 正規化的提示：種類是資訊，D402 第 5 點要它列進 `advisory`；覆蓋的其他資訊（沒涵蓋的邊界）照舊不列。
		if (finding.kind === 'information' && finding.code === NORMALIZATION_HINT_CODE) {
			if (once('information', finding.code, finding.nodeId, finding.path, finding.target, finding.message)) advisory.push({ kind: 'information', finding: { code: finding.code, node: finding.nodeId, path: finding.path }, message: finding.message, ...before })
			continue
		}
		classify(finding.kind, { finding: { code: finding.code, node: finding.nodeId, path: finding.path }, message: finding.message, ...(finding.target === undefined ? {} : { target: finding.target }), ...before })
	}

	const openThreads: HandoffOpenThread[] = []
	const decisions: HandoffDecision[] = []
	for (const thread of counted) {
		const anchored = anchorId(thread.anchor)
		const binding = thread.decision?.binding
		if (thread.decision && (thread.decision.text !== '' || binding)) {
			decisions.push({
				ref: thread.id,
				anchor: thread.anchor,
				text: thread.decision.text,
				recordedAt: thread.decision.recordedAt,
				changeSetId: thread.changeSetId,
				...(binding ? { kind: binding.kind, binds: binding.binds, ...(binding.finding ? { finding: binding.finding } : {}), inEffect: input.waivers ? input.waivers.evaluator.inEffect(binding, input.waivers.contradictions) : false } : {}),
			})
		}
		if (thread.kind !== REVIEW_THREAD_KIND || !(ACTIVE_REVIEW_STATES as readonly string[]).includes(thread.state)) continue
		openThreads.push({ ref: thread.id, anchor: thread.anchor, state: thread.state, blocking: thread.blocking, changeSetId: thread.changeSetId })
		if (thread.blocking) {
			const row = 'node' in thread.anchor && thread.anchor.row !== undefined ? ` (example row ${thread.anchor.row})` : ''
			blocking.push({ kind: 'openBlockingThread', finding: { code: 'review.open_blocking_thread', node: anchored, path: '/' }, thread: thread.id, message: `A blocking review thread on ${anchored}${row} is still ${thread.state}; resolve or dismiss it before the formal handoff (G2; 27 §3, D126).` })
		}
	}

	const order = (a: ReadinessEntry, b: ReadinessEntry) => compareCodeUnits(a.finding.node ?? '', b.finding.node ?? '') || compareCodeUnits(a.finding.file ?? '', b.finding.file ?? '') || compareCodeUnits(a.finding.path, b.finding.path) || compareCodeUnits(a.finding.code, b.finding.code) || compareCodeUnits(a.thread ?? '', b.thread ?? '') || compareCodeUnits(a.message, b.message) || compareCodeUnits(a.target ?? '', b.target ?? '')
	return Object.freeze({
		readiness: Object.freeze({ blocking: Object.freeze(blocking.sort(order)), advisory: Object.freeze(advisory.sort(order)), ...(input.base === undefined ? {} : { base: input.base?.commit ?? null }) }),
		unresolved: Object.freeze({
			openThreads: Object.freeze(openThreads),
			danglingLinks: Object.freeze(danglingLinks.sort((a, b) => compareCodeUnits(a.node, b.node) || compareCodeUnits(a.path, b.path) || compareCodeUnits(a.code, b.code) || compareCodeUnits(a.message, b.message) || compareCodeUnits(a.target ?? '', b.target ?? ''))),
			validation: Object.freeze(validation.sort((a, b) => compareCodeUnits(a.node, b.node) || compareCodeUnits(a.path, b.path) || compareCodeUnits(a.code, b.code) || compareCodeUnits(a.message, b.message) || compareCodeUnits(a.target ?? '', b.target ?? ''))),
		}),
		decisions: Object.freeze(decisions),
	})
}
