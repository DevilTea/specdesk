import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type JsonObject } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { claimTargets, type ClaimTarget } from './claim-results'
import { shapeSamples, type ShapeSamples } from './shape-evidence'
import { anchorsOf, isDerivableAnchor, isNounAnchor, isOperationAnchor, resourceDeleted, type AnchorKind, type LifecycleAnchor } from './anchors'
import { collectBoundaryFacts, domainEndName, ruleBoundaryCoverage, withoutImpossible, type RuleBoundaryCoverage, type UncoveredBoundary } from './boundary-coverage'
import { checkBoundarySuggestions, type BoundarySuggestions } from './boundary-suggestions'
import { DEFAULT_EXPRESSION_SAMPLING } from 'bedrock/expression'

import { breather } from './breather'
import { claimGate, type ClaimGate } from './claim-plan'
import type { ClaimSubject } from './claim-slice'
import { localDefinitionTypes, validateDecisionTable, type StoredDecisionTable } from './decision-table'
import { checkDecisionTable, type DecisionTableAnalysisView, type DecisionTableContext } from './decision-table-check'
import { deriveLifecyclePaths, type DerivedPathOptions, type DerivedPathsStatus } from './derived-paths'
import { EXAMPLES_FIELD } from './examples'
import { analyzeExamples, EXAMPLES_VALIDATE_BUDGET, type ExampleRowFacts, type ExamplesAnalysis } from './examples-check'
import { emptyTargetCounts, exampleTargetKey, indexExampleTargets, ruleExampleTargets, scenariosOf, shapeUsed, summarizeExampleTargets, targetResult, type ExampleTarget, type ExampleTargetCounts, type ExampleTargetIndex, type ExampleTargetResult, type ExampleTargetScenario, type ExampleTargetSummary, type RuleExampleTargets } from './example-targets'
import type { ExampleLifecycleLookup } from './examples-columns'
import { callOnly } from './effect-values'
import { closureOf } from './expression-compile'
import { boundedText, sampledOn, checkAnchor, checkDefinition, SUGGESTION_SAMPLING_BUDGET, type AnchorSamplingVerdict, type SuggestedExampleRow } from './expression-sampling'
import type { ExpressionWorld } from './expression-world'
import type { GuardAbstraction } from './guard-abstraction'
import { checkedScenarioCells, replayIn, indexExampleLifecycles, indexExamplesContext, indexGuardAbstraction, indexInvariantAnchors, indexLifecycleResolver, indexWorld } from './index-contributors'
import { computedPicks, predicateReads, unsourcedNouns, valueSupply } from './operation-choices'
import { checkOperationInvariant, invariantPremise, invariantSubject, outcomeEffects, type ConclusionVerdict, type InvariantSubject, type PickPremise } from './operation-conclusions'
import { outcomeReads } from './operation-returns'
import { lifecycleDigest } from './lifecycle'
import { assertionKey, checkLifecycle, type LifecycleCheck } from './lifecycle-check'
import { lifecycleCompiledName } from './lifecycle-elements'
import { lifecycleModelOf, type LifecycleModel } from './lifecycle-model'
import { normalizationHintMessage, NORMALIZATION_HINT_CODE, ruleNormalization, summarizeNormalization, type NormalizationSummary, type RuleNormalization } from './normalization'
import { refReferences } from './noun-type'
import { columnReferences } from './output-reads'
import { LIFECYCLE_RESOURCE_KIND, ruleParentOf } from './schema'

/**
 * 測試依據覆蓋和追溯矩陣（P1-15；11 §6、§7.4、§7.5，18 §2.1，01 §3 的 G2 表，D84、D90、D142、D250、D264、D265、D276、D278、
 * D279、D321）。追溯矩陣（P1-26）和 G2 的 `readiness`（P1-16）都用 {@link computeCoverage} 的同一份結果（11 §6「和 D84 的需求覆蓋、
 * 測試依據覆蓋用同一份計算」），不另外算。
 *
 * **列**：衍生索引裡每條實際上沒有軟刪除的 Rule 一列（所屬的 Feature 也沒有軟刪除，11 §2〔推得：D58、D321〕；讀取和交接預設排除已刪除的節點）。
 * 同一個 ID 出現在兩個檔案時（D255，validate 本來就擋 merge）只列一次，用依檔案排序的第一份。依檔案、位置排序。
 *
 * **驗證依據**（11 §6 的表〔共識：D264〕）：每一列至少要有一個被接受的驗證依據，列出全部的依據和種類（{@link CoverageEvidence}）：
 * - `scenario`：有沒有軟刪除的 Scenario 直接 `demonstrates` 這條 Rule（D84）。`demonstrates` Feature 不展開到它的
 *   Rule（和 11 §7.5 的檢查標示相同）。這是宣告的關係，和 Scenario 的 `eventPath` 能不能重放無關。
 * - `decision_table`：它的決策表通過檢查器（§8），見下方「通過檢查器」。
 * - `invariant_anchor`：錨定在事件或狀態上的 invariant 錨點，同時滿足 D279 的三個條件：錨定的事件或狀態出現在衍生路徑上（11 §7.5，
 *   依事件效果的覆蓋，`derived-paths.ts`）；那份 Lifecycle 的檢查有完成（`checkLifecycle` 的 `status: 'complete'`，不是檢查沒有完成）；
 *   沒有未豁免的必要 assertion FAIL。描述成「衍生路徑的證據」；不要求有對應的 assertion（D261 的時機）。錨點連到 Predicate 時（W-03g1，11 §6
 *   「invariant 錨點連到 Predicate 時」〔共識：D312、D327、D355〕），第二個條件換成「Predicate 在例子表上都成立，而且沒有已知矛盾」：範圍是整個 Workspace 裡落在
 *   錨定處的例子列，加上 `demonstrates` 這條 Rule、在那份 Lifecycle 上沒有位置的 Scenario 的列（`invariant-anchors.ts`、`examples-check.ts`），至少一列；層級是
 *   例子一致（`examples`），主張寫列數。範圍是空的另外列一筆未完成（{@link CoverageFinding}）。錨點寫了 `assume` 時（W-03g2，D368）另外在滿足 `assume` 的
 *   樣本上抽樣：沒有反例時層級是抽樣通過（`sampled`），有反例是已知矛盾、不算依據；沒有樣本滿足 `assume` 或抽樣沒有做完時維持例子一致。「沒有已知矛盾」
 *   也看 Predicate 的閉包裡的定義在抽樣和範圍檢查找到的矛盾（D355 第 3 點：不論來自範圍內的列、PBT 或範圍檢查）。
 *   錨在操作上的 invariant（D463；11 §6〔推得：D327、D355、D463、D464〕）比照：範圍是 `when` 是那個操作、而且模型算出的結果等於錨點的 `outcome` 的例子列（`examples-check.ts`），
 *   至少一列、沒有不成立、沒有已知矛盾、都檢查完時是依據（層級是例子一致，帶 `operationId`、`outcome`，沒有 `lifecycleId`）；沒有衍生路徑的條件，也不在 `assume` 下抽樣。
 *   範圍是空的一樣列 `anchor.invariant_examples_empty`。
 * - 每一項依據帶層級（{@link EvidenceLevel}，D312「證據層級和依據種類分開標示」）。
 * - `accepted`：人在 review 接受的其他依據（D278）：節點上的 Decision，種類是「接受為驗證依據」，綁定的 digest 和節點目前的 digest
 *   相同；內容改變就失效。
 * - 測試案例（`verifies`，D90）屬於測試案例模組（19），第 1 階段還沒有這種資源，所以沒有這個種類；模組做出來時在這裡加一種依據和
 *   追溯矩陣的一欄（01 §3：「測試案例模組啟用時也算入測試案例」）。
 * - permission 錨點不算覆蓋：錨定的事件出現在衍生路徑上時，Lifecycle 欄顯示「事件可達」（`event_reachable`），不是依據（D264）。
 *   condition、data 錨點只列在 Lifecycle 欄，不是依據。
 * - 名詞（F-02）不是需求，不在覆蓋的單位裡：列只有 Rule，名詞本來就不會出現，也不需要排除的標示（11 §6〔共識：D321〕）。D267、D280 的
 *   定義類 Rule 和 `excluded` 狀態拿掉了。
 *
 * **D279 的細節**〔推得〕：
 * - 錨點所在的 Lifecycle 已軟刪除時不算依據（和 11 §7.5「重放的檢查標示只在 Lifecycle 沒有軟刪除時標上」一致；錨點本身照 D110 只
 *   產生警告），Lifecycle 欄標 `lifecycle_deleted`。
 * - 衍生路徑被截斷（`truncated`，預算或案例數上限）時，已經列出的路徑仍然是模型上合法的路徑，所以路徑上出現的事件、狀態照樣算；
 *   沒出現的是預算用完、沒有查完，照 D276 標成檢查沒有完成（`check_incomplete`），不是 `not_on_derived_path`。permission 錨點相同。
 * - 必要 assertion 的標示寫在 assertion 元素上（`necessary`，必填，D323），`true` 才算必要。
 * - 豁免（D278）是 Lifecycle 上的 Decision，種類是「豁免」，綁定行為投影的 digest（18 §2.1，D323、D339）：只改說明或 `key` 不會讓豁免失效。一份
 *   每一個必要 assertion FAIL 都要有豁免涵蓋，涵蓋哪些照交接的 readiness 算（11 §7.4、D577）；依據靠豁免成立時，主張寫出那個 Decision（D265）。
 *
 * **通過檢查器**（11 §6 的檢查標示：「決策表通過檢查器，沒有缺口和矛盾」；W-03e 改用 `bedrock/decision` 的結果，D264、D326）：表格本身合法；
 * 欄的來源、輸出的名詞、Lifecycle、member、狀態都解析得到（有 error 時沒有分析結果），而且 Lifecycle 沒有軟刪除（11 §6：所在的 Lifecycle
 * 已軟刪除時不算依據；名詞、公式、Predicate 已軟刪除只是 warning，照樣看分析的結果）；bedrock 判斷沒有缺口、沒有矛盾（依 hit policy）：方塊代數算完（`complete`），或超過預算改由 solver 判斷
 * （`fallback`，solver 在格點上精確，11 §8〔推得：D312、D326〕）；solver 也超過預算（`incomplete`）時不知道，不算；可能的值域不是空的
 * （0 個可能的組合的表不算，11 §6〔推得：D264、D276〕）。重疊、到不了或不會生效的規則、guard 的檢查不影響（11 §6 只列缺口和矛盾）。缺口是
 * 全部宣告的狀態的組合；只算可達的組合（D263）在 P1-33。
 *
 * **檢查標示**（11 §6〔共識：D250、D265〕；{@link CoverageCheckMark}）：和依據分開，標示本身不改變覆蓋算不算通過。每個標示的 `claim`
 * 寫出實際檢查了什麼，不寫籠統的「經過檢查」。三種來源：
 * - `event_path_replay`：Scenario 格。帶 `eventPath` 的 Scenario 在 Lifecycle 上重放成功（`index-contributors.ts` 的
 *   `checkedScenarioCells`：Lifecycle、Scenario 都沒有軟刪除）。
 * - `anchored_event_on_derived_path`：Lifecycle 格，只有 `event` 錨點（任何種類）。錨定的事件出現在衍生路徑上，而且錨定處沒有
 *   assertion FAIL。merifold 的 assertion 結果對不到單一事件，所以這裡用保守的讀法：那份 Lifecycle 的檢查有完成，而且沒有任何
 *   assertion FAIL（必要或探索性、豁免與否都算）；`claim` 照實寫出這一點（見回報）。Lifecycle 已軟刪除時不標。
 * - `decision_table_checker`：Rule 本身那一列（`marks`）。和 `decision_table` 依據同一個條件。
 * - `examples_consistent`（W-03g1，11 §6 的第四種來源〔推得：D250、D265、D312〕）：Scenario 格的 `examplesMark`。例子表的每一列在公式、決策表和 Lifecycle 上
 *   都一致（見 `examplesMark`）。
 *
 * **邊界覆蓋**（W-03g1，11 §6〔共識：D328〕，`boundary-coverage.ts`）：每一列的 `boundaries`，沒有例子的門檻和值域端點列成資訊（`example.boundary_uncovered`），
 * 不屬於四種，不改變覆蓋。整個 Workspace 的例子表每份索引跑一次（和 validate 同一份判斷、同樣大小的一份預算）。
 *
 * **範例的目標、命中和斷言**（11 §6〔共識：D455〕，`example-targets.ts`）：每一列另外帶 `exampleTargets`：這條 Rule 的每個主張目標（公式、Predicate、門檻、
 * 決策表分支、guard、連到 Predicate 的 invariant 錨點）有沒有例子列命中、有沒有斷言、結果如何；沒有任何目標的列標 `textOnly`。沒命中的門檻指向同一條 Rule 的
 * `example.boundary_uncovered`（建議的例子列在那一筆，D347）。只是報告：算不算覆蓋、依據、層級、缺口和 `findings` 都不變，不擋 G2（D455；D472 的設定在建模擴充第 0 步）。摘要另外帶 `exampleTargets`。
 *
 * **追溯矩陣的欄位**（11 §6〔共識：D142、D250〕）：「Scenario」欄（`scenarios`）列手寫的 Scenario；「Lifecycle」欄（`lifecycle`）列
 * 這條 Rule 的錨點，invariant 錨點標「衍生路徑的證據」、permission 錨點標「事件可達」。決策表和「其他」兩種依據沒有對應的欄，標在
 * Rule 本身那一列（`evidence`、`marks`）。`realizes`（UI）、`governedBy`（API）、`verifies`（測試案例）的欄屬於之後階段的模組，
 * 沒有啟用的模組不顯示欄位（D46），所以第 1 階段的欄位是 {@link TRACEABILITY_COLUMNS}。UI 需求覆蓋（D84，UI 模組）也在之後的階段，
 * 單位同樣是 Rule，名詞不在裡面（D321）。
 *
 * **覆蓋缺口**（D265、D276 的第四種診斷）：沒有依據的列，各產生一筆 {@link CoverageGap}。是否阻擋 G2 由 Workspace
 * 設定決定，預設不擋（D90、11 §7.4、D472）：Workspace 設定的 `handoff.blockingCoverageGaps` 列了 `testBasis` 時，呼叫端用 {@link CoverageOptions.gapsBlock}
 * 傳入，預設 `false`。
 * G2 的閘門本身在第 6 階段（D265），第 1 階段由 P1-16 的 `readiness` 呈現。
 *
 * **D278 的 Decision**：Decision 的種類（「豁免」「接受為驗證依據」）在 W-03h2 加上。預設的來源 {@link NO_COVERAGE_DECISIONS}
 * 沒有 Decision（`accepted` 依據和豁免都不會出現）；交接（`handoff/context.ts`）把範圍內節點上算數的 Decision 轉成
 * {@link CoverageDecision}，並用交接 pin 的 digest（`impact/semantic-diff.ts` 的 `pinDigestOf`）當 {@link CoverageOptions.nodeDigest}。
 */

/** 第 1 階段追溯矩陣的欄（11 §6）：沒啟用的模組不顯示欄位（D46），UI、API、測試案例的欄在之後的階段。 */
export const TRACEABILITY_COLUMNS = Object.freeze(['scenario', 'lifecycle'] as const)

/**
 * Lifecycle 分析的固定假設（18 §2.1〔共識：D263〕，第三句 2026-12-15 由 D418 改寫）：條件事件是環境的自由選擇；不含資料；不算次數，除非作者把次數
 * 寫成模型裡的狀態；沒有時間。系統分不出哪一台 member 是計數器（D416），所以這是對每一份 Lifecycle 都成立的同一句。invariant 錨點的依據
 * 帶上這份說明（D265：每一項證據都帶種類、主張和假設）。
 */
export const LIFECYCLE_ANALYSIS_ASSUMPTIONS: readonly string[] = Object.freeze([
	'Condition events are a free choice of the environment.',
	'The model has no data.',
	'The model does not count how many times something happened, unless the author wrote the count as states of the model; it has no time.',
])

export type CoverageEvidenceKind = 'scenario' | 'decision_table' | 'invariant_anchor' | 'shape' | 'accepted'

/**
 * 證據層級（11 §6「證據層級和依據種類分開標示」〔共識：D312〕，D306 的四層；18 §2.1〔推得：D264、D265、D306、D312、D368〕）：`structure` 結構正確、`examples`
 * 例子求值一致、`sampled` 抽樣通過、`bounded` 限定大小（每份 list 最多幾筆的輸入全部成立，D496 (2)）、`proved` 證明。W-03g1 產生的層級：Scenario `demonstrates` 是 `structure`，例子表每一列都一致（`examplesMark`）而且列實際求值到這條 Rule 的定義時是 `examples`；衍生路徑的證據、人接受的其他依據是 `structure`；invariant 錨點連到
 * Predicate 時是 `examples`；決策表通過檢查器是 `proved`（18 §2.1：方塊代數在格點上精確）。`sampled` 和公式的證明在 W-03g2。
 */
export type EvidenceLevel = 'structure' | 'examples' | 'sampled' | 'bounded' | 'proved'

/** 證據層級由弱到強（D306 的四層加 D496 (2) 的限定大小）：{@link strongestEvidenceLevel} 和摘要的 `byLevel` 照這個順序。 */
export const EVIDENCE_LEVELS: readonly EvidenceLevel[] = Object.freeze(['structure', 'examples', 'sampled', 'bounded', 'proved'])

/** `size`：層級是限定大小時，操作前每份 list 最多幾筆。 */
type EvidenceBase = Readonly<{ level: EvidenceLevel; claim: string; assumptions: readonly string[]; size?: number }>

/** 一個被接受的驗證依據（11 §6 的表）：種類、層級、主張和假設（D265、D312）。 */
export type CoverageEvidence =
	| EvidenceBase & Readonly<{ kind: 'scenario'; scenarioId: string }>
	| EvidenceBase & Readonly<{ kind: 'decision_table' }>
	| EvidenceBase & Readonly<{ kind: 'invariant_anchor'; lifecycleId?: string; event?: string; state?: string; member?: readonly string[]; operationId?: string; outcome?: string; predicate?: string }>
	| EvidenceBase & Readonly<{ kind: 'shape'; nounId: string; fields: readonly string[] }>
	| EvidenceBase & Readonly<{ kind: 'accepted'; decisionId: string }>

export type CoverageCheckMarkSource = 'event_path_replay' | 'anchored_event_on_derived_path' | 'decision_table_checker' | 'examples_consistent'

/** 檢查標示（11 §6）：`claim` 寫出實際檢查了什麼（D265）。不改變覆蓋算不算通過。 */
export type CoverageCheckMark = Readonly<{ source: CoverageCheckMarkSource; claim: string }>

/** Scenario 格：`mark` 是 `eventPath` 重放成功，`examplesMark` 是例子表的每一列都一致（W-03g1，11 §6 的第四種來源）。 */
export type CoverageScenarioCell = Readonly<{ scenarioId: string; mark?: CoverageCheckMark; examplesMark?: CoverageCheckMark }>

/**
 * Lifecycle 欄的一格的狀態：
 * - `derived_path_evidence`：invariant 錨點，D279 的三個條件都成立（算依據）。
 * - `event_reachable`：permission 錨點，錨定的事件出現在衍生路徑上（只顯示，不算依據）。
 * - `not_on_derived_path`：invariant、permission 錨點，錨定的事件或狀態沒有出現在衍生路徑上。
 * - `check_incomplete`：Lifecycle 的檢查沒有完成（invariant），或沒有衍生路徑（`define()` 超過預算）。
 * - `necessary_assertion_failed`：invariant 錨點，那份 Lifecycle 有未豁免的必要 assertion FAIL。
 * - `lifecycle_deleted`、`lifecycle_missing`、`lifecycle_invalid`：Lifecycle 已軟刪除、不存在（包括讀不懂的檔案），或內容不合法（只會出現
 *   在繞過服務的檔案）。
 * - `listed`：condition、data 錨點，只列出（沒有衍生路徑的標示）。
 * - invariant 錨點連到 Predicate 時（W-03g1；D312 第 4 點的第二個條件換成「Predicate 在例子表上都成立，而且沒有已知矛盾」）：
 *   - `examples_consistent`：三個條件都成立（算依據，層級是例子一致）；
 *   - `sampled_under_assume`：三個條件都成立，錨點寫了 `assume`，滿足 `assume` 的樣本上 Predicate 也都成立（算依據，層級是抽樣通過，D368）；
 *     `assume_counterexample`：有樣本滿足 `assume` 而 Predicate 不成立（已知矛盾，D368）；
 *     `assume_vacuous`：證明了 `assume` 永遠不成立（未完成，不算依據，列都成立也一樣，D579 (4)）；
 *   - `predicate_violated`：範圍裡有列 Predicate 不成立（已知矛盾，D327）；`predicate_contradiction`：Predicate 或它依賴的公式上有其他已知矛盾（D355 第 3 點）；
 *   - `examples_unfinished`：依 `demonstrates` 進來的列求不出 Predicate（未完成，D355 第 2 點）；`examples_empty`：範圍是空的（未完成）；
 *   - `checks_pending`、`checks_unavailable`：Predicate 或它依賴的公式的主張還沒算完、算過沒有結果（D499），還不知道有沒有已知矛盾，所以不算依據；
 *   - `check_incomplete`：範圍裡有列的求值超過上限或預算；`predicate_unresolved`：Predicate 解析不到或不是 Predicate（validate 的 error）；
 *     `predicate_deleted`：Predicate 所在的 Rule 實際上已刪除（validate 只警告；不算依據，比照所在的 Lifecycle 已軟刪除，11 §6〔共識：D384〕），復原後自動回來。
 */
export type CoverageAnchorStatus =
	| 'derived_path_evidence'
	| 'examples_consistent'
	| 'sampled_under_assume'
	| 'assume_counterexample'
	| 'assume_vacuous'
	| 'predicate_violated'
	| 'predicate_contradiction'
	| 'examples_unfinished'
	| 'examples_empty'
	| 'predicate_unresolved'
	| 'predicate_deleted'
	| 'event_reachable'
	| 'not_on_derived_path'
	| 'check_incomplete'
	| 'checks_pending'
	| 'checks_unavailable'
	| 'necessary_assertion_failed'
	| 'lifecycle_deleted'
	| 'lifecycle_missing'
	| 'lifecycle_invalid'
	| 'listed'

/** Lifecycle 欄的一格：`event`、`state` 是元素 ID，`member` 是狀態的 member 路徑（D323）。 */
export type CoverageLifecycleCell = Readonly<{ lifecycleId: string; kind: AnchorKind; event?: string; state?: string; member?: readonly string[]; predicate?: string; status: CoverageAnchorStatus; mark?: CoverageCheckMark }>

/** `undecided`：現在沒有依據，但有 invariant 錨點的主張還沒有結果（D499）：可能有依據，也可能是缺口，不算進任何一邊。 */
export type CoverageRowStatus = 'covered' | 'gap' | 'undecided'

/**
 * 一條 Rule 的依據裡最強的層級（11 §6「每條 Rule 最強的層級」〔共識：D451〕）：照 {@link EVIDENCE_LEVELS} 的順序取最強的一個；沒有依據時沒有。
 * 只是顯示，算不算覆蓋照舊（D264）。
 */
export function strongestEvidenceLevel(evidence: readonly Readonly<{ level: EvidenceLevel }>[]): EvidenceLevel | undefined {
	let strongest = -1
	for (const item of evidence) strongest = Math.max(strongest, EVIDENCE_LEVELS.indexOf(item.level))
	return strongest < 0 ? undefined : EVIDENCE_LEVELS[strongest]
}

export type CoverageRow = Readonly<{
	nodeId: string
	nodeKind: 'rule'
	/** 所屬的 Feature（`parent`，D321）。 */
	parent: string
	/** Rule 的檔案（D321 之後每條 Rule 一個檔案）。 */
	file: string
	/** `covered`：至少一個依據；`gap`：沒有依據（覆蓋缺口）；`undecided`：還不知道（{@link CoverageRowStatus}）。 */
	status: CoverageRowStatus
	/**
	 * 有 invariant 錨點的主張還在算、或算過沒有結果（D499）：那些錨點還沒算成依據，也沒有算成矛盾，所以 `evidence` 可能少列、`strongestLevel` 可能更高。
	 */
	checksPending?: true
	checksUnavailable?: true
	/** 被接受的驗證依據，依 Scenario、決策表、invariant 錨點、其他的順序。 */
	evidence: readonly CoverageEvidence[]
	/** `evidence` 裡最強的層級（D451 第 (6) 點，{@link strongestEvidenceLevel}）；缺口的列沒有。 */
	strongestLevel?: EvidenceLevel
	/** 「Scenario」欄：直接 `demonstrates` 它的手寫 Scenario（依檔案排序）。 */
	scenarios: readonly CoverageScenarioCell[]
	/** 「Lifecycle」欄：它的錨點（照錨點的順序）。 */
	lifecycle: readonly CoverageLifecycleCell[]
	/** Rule 本身那一列的檢查標示（決策表）。 */
	marks: readonly CoverageCheckMark[]
	/** 邊界覆蓋（W-03g1，`boundary-coverage.ts`）：只是資訊，不改變覆蓋算不算通過（D328）。沒有門檻也沒有值域端點時沒有。 */
	boundaries?: RuleBoundaryCoverage
	/** 正規化覆蓋率（W-07，D402，`normalization.ts`）：有哪些結構化內文、有沒有標「不需要正規化」、有沒有提示。和上面的測試依據覆蓋是兩件事。 */
	normalization: RuleNormalization
	/** 範例的目標、命中和斷言（D455 第 (1) 點，`example-targets.ts`）：只是報告，不改變上面的覆蓋。 */
	exampleTargets: RuleExampleTargets
	/** 狀態模型的主張，每一條是一個目標，標結論和層級（17 §9.3〔推得：D492 (1)、D563〕）：只是報告，不改變上面的覆蓋。沒有主張、或還沒有開放時沒有。 */
	claims?: readonly ClaimTarget[]
}>

/**
 * 覆蓋算出來的其他診斷（W-03g1）：要看整個 Workspace 的例子列才知道，所以不在只看幾個資源的 validate 裡，跟著覆蓋回報，G2 的 `readiness`（W-03h1）用同一份。
 * - `anchor.invariant_examples_empty`（未完成）：invariant 錨點連到 Predicate，範圍是空的（11 §6〔推得：D276、D327、D355〕）。位置是錨點。
 * - `example.boundary_uncovered`（資訊，不屬於四種，D328）：沒有例子的門檻或值域端點。位置是 Rule 裡的比較、決策表的儲存格或公式的型別；名詞的值域端點不在 Rule 裡，
 *   位置是空的，`target` 是名詞。每一筆附落在缺的切換點或端點上的建議的例子列（`suggestions`，W-03g2，D347 第 3 點），證明落不上去的列在 `unreachable`；缺的全部證明了哪一列都落不上去時不報（D538）。
 * - `rule.normalization_hint`（資訊，不屬於四種，D402 第 4 點）：statement 有沒被檢查到的數值片段，卻沒有決策表、公式或 Predicate（W-07、W-08，`normalization.ts`；D413）。位置是 `/statement`。
 *   只看這條 Rule 自己，放在覆蓋裡是因為它和覆蓋一起顯示（Workbench 的追溯矩陣、交接的 `readiness`，D402 第 5 點）。
 * - {@link OUTCOME_TARGETS_INCOMPLETE_CODE}（檢查沒有完成）：節點是操作，只在交接用（{@link operationOutcomeIncomplete}），覆蓋報告的 `findings` 沒有。
 */
export type CoverageFinding = Readonly<{
	kind: DiagnosticKind
	code: string
	nodeId: string
	nodeKind: 'rule' | 'operation'
	file: string
	path: string
	message: string
	target?: string
	/** `example.boundary_uncovered` 才有：落在缺的切換點或端點上的建議的例子列（W-03g2，`boundary-suggestions.ts`；輸入填好、預期留空、不儲存，D347 第 3 點）。 */
	suggestions?: readonly SuggestedExampleRow[]
	/** `example.boundary_uncovered` 才有：證明沒有任何輸入落得上去的切換點或端點。缺的全部是這種、而且哪一列都落不上去時，整筆不報（D538）。 */
	unreachable?: readonly string[]
	/** 這次的抽樣預算用完，沒有找建議的例子列。 */
	suggestionsSkipped?: true
	/** 建議的例子列還在算、或算過沒有結果（D499），所以沒有列。 */
	suggestionsPending?: true
	suggestionsUnavailable?: true
}>

/**
 * 覆蓋缺口（D265、D276 的第四種診斷；21 §4 的 E 級，D472）。`blocking` 照 Workspace 設定（{@link CoverageOptions.gapsBlock}），預設不擋。
 * `coverage.no_evidence` 是測試依據的缺口（沒有依據的 Rule）；`coverage.example_target` 是 D455 的目標缺口（{@link exampleTargetGaps}），`path` 是
 * 目標在 Rule 檔案裡的位置，覆蓋報告的 `gaps` 不列，只有設定成擋 G2 時交接的 `readiness` 才列；操作的結果目標的缺口（{@link operationOutcomeGaps}，D492 (2)）同一個
 * 診斷碼，節點是操作（`nodeKind: 'operation'`），位置是結果在操作檔案裡的位置。
 */
export type CoverageGap = Readonly<{
	category: 'coverage_gap'
	code: 'coverage.no_evidence' | 'coverage.example_target'
	nodeId: string
	nodeKind: 'rule' | 'operation'
	file: string
	blocking: boolean
	message: string
	path?: string
	/** 操作的結果目標的缺口才有：結果 ID。交接比對 base 時用它代替 `path` 裡的位置（D459、D483 (2)：結果是有 ID 的元素，插入、調換順序不改變是不是同一個缺口）。 */
	target?: string
}>

/**
 * D455 的目標缺口算哪幾種結果（11 §6「缺口」〔共識：D455〕：補了命中那個分支、有對應的預期值而且通過的列之後缺口才消失）〔判讀〕：沒命中、命中了但缺預期值、
 * 求不出值或分析沒有完成、有關的列不符而無法判斷、不符。通過不是缺口；經證實走不到（`unreachable`）和還沒檢查（`unchecked`，檢查沒有完成，D 級）分開，不算。
 */
const EXAMPLE_TARGET_GAP_RESULTS: ReadonlySet<ExampleTarget['result']> = new Set(['not_hit', 'no_expected', 'not_evaluable', 'inconclusive', 'mismatch'])

/**
 * D455 的目標缺口（2026-12-18 D472 修訂：E 級的覆蓋缺口，Workspace 設定可以改成擋 G2，預設不擋）：每條列進覆蓋的 Rule 的每個目標，結果在
 * {@link EXAMPLE_TARGET_GAP_RESULTS} 裡時一筆，位置是目標的 `path`。
 */
export function exampleTargetGaps(rows: readonly Pick<CoverageRow, 'nodeId' | 'nodeKind' | 'file' | 'exampleTargets'>[], blocking: boolean): readonly CoverageGap[] {
	return rows.flatMap(row => row.exampleTargets.targets.filter(target => EXAMPLE_TARGET_GAP_RESULTS.has(target.result)).map((target): CoverageGap => ({
		category: 'coverage_gap',
		code: 'coverage.example_target',
		nodeId: row.nodeId,
		nodeKind: row.nodeKind,
		file: row.file,
		blocking,
		path: target.path,
		message: `The ${target.kind.replaceAll('_', ' ')} target${target.key === undefined ? '' : ` ${target.key}`} at ${target.path} of the Rule ${row.nodeId} has no example row that hits it with a passing expected value (result: ${target.result}; 11 §6, D455, D472).`,
	})))
}

/**
 * 操作的結果目標的缺口（D492 (1)、(2)）：每個操作的每個結果，結果在 {@link EXAMPLE_TARGET_GAP_RESULTS} 裡時一筆，診斷碼和 Rule 的目標缺口相同
 * （`coverage.example_target`），節點是操作，位置是結果在操作檔案裡的位置。交接在 `handoff.blockingCoverageGaps` 列了 `exampleTargets` 時用（範圍內的 Rule 錨定的操作）。
 */
export function operationOutcomeGaps(operations: readonly Pick<CoverageOperationRow, 'nodeId' | 'file' | 'outcomes'>[], blocking: boolean): readonly CoverageGap[] {
	return operations.flatMap(operation => operation.outcomes.filter(target => target.gap).map((target): CoverageGap => ({
		category: 'coverage_gap',
		code: 'coverage.example_target',
		nodeId: operation.nodeId,
		nodeKind: 'operation',
		file: operation.file,
		blocking,
		path: target.path,
		target: target.outcome,
		message: `The outcome ${target.key} at ${target.path} of the operation ${operation.nodeId} has no example row that tests the operation and ${target.source === 'environment' ? 'gives this outcome with at least one after column, all of them passing' : 'expects this outcome in a passing outcome column'} (result: ${target.result}; 11 §6, D491, D492${target.source === 'environment' ? ', D578' : ''}).`,
	})))
}

/**
 * 操作的一個結果目標（11 §6〔共識：D491 (2)〕）：`outcome` 是結果 ID，`path` 是它在操作檔案裡的位置。結果照 D455 分：沒命中（`not_hit`）、還沒檢查
 * （`unchecked`，求值預算跳過的列可能給它）、命中了但缺結果欄（`no_expected`）、求不出（`not_evaluable`）、不符（`mismatch`）、通過（`passed`）。
 * 由環境決定的結果（`source: "environment"`）看列的 after 欄，缺的是 after 欄（D578 (3)）。
 * 缺口和 Rule 上的目標相同（D492 (1)）：結果在 {@link EXAMPLE_TARGET_GAP_RESULTS} 裡的都是，`gap` 是 `true`（{@link operationOutcomeGaps}；Workbench 照它標，不另外判斷）。
 * `scenarios` 是有關的 Scenario（照檔案順序），和 Rule 的目標同一個形狀。
 */
export type OperationOutcomeTarget = Readonly<{ outcome: string; key: string; kind: 'success' | 'failure'; source?: 'environment'; path: string; result: ExampleTargetResult; gap: boolean; scenarios: readonly ExampleTargetScenario[] }>

/**
 * 一個沒有軟刪除的操作的結果目標（D491 (2)）：照結果在 `outcomes` 的順序；`counts` 是依結果分別數的目標數。`incomplete` 是有結果目標還沒檢查（`unchecked`：
 * 求值的預算或只為結果目標合成的預算用完，有測這個操作的列沒有算），所以這個操作的結果目標沒有查完，有沒有缺口不知道（D276，D472 的 D 級）。
 */
export type CoverageOperationRow = Readonly<{ nodeId: string; nodeKind: 'operation'; key: string; file: string; outcomes: readonly OperationOutcomeTarget[]; counts: ExampleTargetCounts; incomplete?: true }>

/** 操作的結果目標沒有查完的提醒（交接的 `readiness.advisory`，檢查沒有完成）的診斷碼。 */
export const OUTCOME_TARGETS_INCOMPLETE_CODE = 'coverage.outcome_targets_incomplete'

/**
 * 結果目標沒有查完的操作（{@link CoverageOperationRow} 的 `incomplete`）：每個一筆檢查沒有完成的發現，節點是操作，位置是 `/outcomes`（D276、D472 (D)、D492 (2)）。
 * 交接在 `handoff.blockingCoverageGaps` 列了 `exampleTargets` 時和結果目標的缺口一起用；沒列時照 Rule 的目標缺口的既有做法不列。
 */
export function operationOutcomeIncomplete(operations: readonly Pick<CoverageOperationRow, 'nodeId' | 'file' | 'incomplete' | 'counts'>[]): readonly CoverageFinding[] {
	return operations.filter(operation => operation.incomplete === true).map((operation): CoverageFinding => ({
		kind: 'checkIncomplete',
		code: OUTCOME_TARGETS_INCOMPLETE_CODE,
		nodeId: operation.nodeId,
		nodeKind: 'operation',
		file: operation.file,
		path: '/outcomes',
		message: `The example rows that test the operation ${operation.nodeId} were not all computed because an evaluation budget ran out, so ${operation.counts.unchecked} of its outcome targets are unchecked and may be coverage gaps (11 §6, D276, D491, D492).`,
	}))
}

/** 操作的結果目標的摘要：操作數、依結果分別數的目標數，和缺口數（結果沒有「預期相符而且通過」的列，D492 (1)；D472 的 E 級）。 */
export type OperationOutcomeSummary = Readonly<{ operations: number; counts: ExampleTargetCounts; gaps: number }>

/** 一組操作的 {@link OperationOutcomeSummary}。 */
export function summarizeOperationOutcomes(operations: readonly Pick<CoverageOperationRow, 'counts'>[]): OperationOutcomeSummary {
	const counts = emptyTargetCounts()
	for (const operation of operations) for (const [result, count] of Object.entries(operation.counts) as [ExampleTargetResult, number][]) counts[result] += count
	let gaps = 0
	for (const result of EXAMPLE_TARGET_GAP_RESULTS) gaps += counts[result]
	return { operations: operations.length, counts, gaps }
}

/** 依最強層級分別數的已覆蓋的 Rule（D451 第 (6) 點）：四個層級都列出，沒有的是 0。 */
export type CoverageLevelCounts = Readonly<Record<EvidenceLevel, number>>

/**
 * 覆蓋的摘要：`counted` 是算進覆蓋的列（每條實際上沒有軟刪除的 Rule），`covered`、`gaps` 是有依據和沒有依據的列，`undecided` 是主張還沒有結果、還不知道的（D499；沒有時沒有這個欄位）；`byLevel` 把 `covered` 的列依
 * 最強層級分開數（11 §6〔共識：D451〕，加起來等於 `covered`）；`shapeOnly` 是 `covered` 裡依據只有形狀的（「只有宣告」，11 §6「形狀的錨點」；沒有時沒有這個欄位）；`normalization` 是正規化覆蓋率（W-07，D402）；`exampleTargets` 是這些列的主張目標依結果分別數，和沒有任何
 * 目標的列數（D455 第 (1) 點）；`operationOutcomes` 是操作的結果目標（D491 (2)，操作不屬於 Feature，追溯矩陣篩選 Feature 時照樣是整個 Workspace 的）。
 */
export type CoverageSummary = Readonly<{ counted: number; covered: number; gaps: number; undecided?: number; shapeOnly?: number; byLevel: CoverageLevelCounts; normalization: NormalizationSummary; exampleTargets: ExampleTargetSummary; operationOutcomes: OperationOutcomeSummary; claims?: ClaimTargetSummary }>
/** 主張的目標：`covered` 是成立而且前提碰得到的，`proved`、`bounded` 把它依層級分開數；`unchecked` 是現在沒有檢查結果的，不算進 `covered`。 */
export type ClaimTargetSummary = Readonly<{ targets: number; covered: number; proved: number; bounded: number; unchecked: number }>

/** 一組列的 {@link CoverageSummary}（覆蓋回報和追溯矩陣篩選之後的列用同一份）；`operations` 是操作的結果目標。 */
export function summarizeCoverage(rows: readonly Pick<CoverageRow, 'status' | 'evidence' | 'strongestLevel' | 'normalization' | 'exampleTargets' | 'claims'>[], operations: readonly Pick<CoverageOperationRow, 'counts'>[] = []): CoverageSummary {
	const claims = rows.flatMap(row => row.claims ?? [])
	const proved = claims.filter(claim => claim.covered && claim.level === 'proved').length
	const byLevel: Record<EvidenceLevel, number> = { structure: 0, examples: 0, sampled: 0, bounded: 0, proved: 0 }
	let covered = 0
	let undecided = 0
	let shapeOnly = 0
	for (const row of rows) {
		if (row.status === 'undecided') undecided += 1
		if (row.status !== 'covered') continue
		covered += 1
		if (row.evidence.every(evidence => evidence.kind === 'shape')) shapeOnly += 1
		if (row.strongestLevel !== undefined) byLevel[row.strongestLevel] += 1
	}
	return { counted: rows.length, covered, gaps: rows.length - covered - undecided, ...(undecided > 0 ? { undecided } : {}), ...(shapeOnly > 0 ? { shapeOnly } : {}), byLevel, normalization: summarizeNormalization(rows.map(row => row.normalization)), exampleTargets: summarizeExampleTargets(rows.map(row => row.exampleTargets)), operationOutcomes: summarizeOperationOutcomes(operations), ...(claims.length > 0 ? { claims: { targets: claims.length, covered: claims.filter(claim => claim.covered).length, proved, bounded: claims.filter(claim => claim.covered).length - proved, unchecked: claims.filter(claim => !claim.checked).length } } : {}) }
}

export type CoverageReport = Readonly<{
	columns: typeof TRACEABILITY_COLUMNS
	rows: readonly CoverageRow[]
	/** 操作的結果目標（D491 (2)）：每個沒有軟刪除的操作一列，照操作 ID。只是報告，不改變上面 Rule 的覆蓋。 */
	operations: readonly CoverageOperationRow[]
	summary: CoverageSummary
	gaps: readonly CoverageGap[]
	/** 覆蓋算出來的其他診斷（{@link CoverageFinding}）。 */
	findings: readonly CoverageFinding[]
}>

/** D278 的 Decision（綁定節點當時的 digest）：`accept_as_evidence` 是「接受為驗證依據」，`waive` 是「豁免」。 */
export type CoverageDecision = Readonly<{ id: string; kind: 'accept_as_evidence'; digest: string }> | Readonly<{
	id: string
	kind: 'waive'
	digest: string
	/** 這份豁免現在涵蓋的必要 assertion（`lifecycle.assertion_failed` 的位置）。呼叫端用判斷交接 readiness 的同一套規則算（`handoff/waivers.ts` 的 `covers`，D329、D577）。 */
	covers: readonly string[]
}>

/** 一個節點（Rule 或 Lifecycle）上記錄的 Decision。呼叫端先載入，這裡同步查。 */
export type CoverageDecisionSource = (nodeId: string) => readonly CoverageDecision[]

/** 還沒有 Decision 的種類（P1-11 之前、P1-16 之前）：一律沒有。 */
export const NO_COVERAGE_DECISIONS: CoverageDecisionSource = () => []

export type CoverageOptions = Readonly<{
	/** Workspace 設定「測試依據的覆蓋缺口是否擋 G2」（D90、D472，`handoff.blockingCoverageGaps` 的 `testBasis`）；預設 `false`。 */
	gapsBlock?: boolean
	/** D278 的 Decision；預設 {@link NO_COVERAGE_DECISIONS}。 */
	decisions?: CoverageDecisionSource
	/** Rule 目前的 digest（交接 pin 的 digest，D247），比對「接受為驗證依據」綁定的 digest；沒有給時這種 Decision 一律不算。 */
	nodeDigest?: (nodeId: string) => string | undefined
	/** 整個 Workspace 的例子表共用的求值預算（預設和一次 validate 相同，`EXAMPLES_VALIDATE_BUDGET`）；只給測試調小，給了就不快取例子表的結果。 */
	examplesBudget?: number
	/** 沒涵蓋的邊界找建議的例子列共用的抽樣預算（預設 `SUGGESTION_SAMPLING_BUDGET`）；只給測試調小。 */
	suggestionBudget?: number
	/** 主張怎麼看（`claim-plan.ts`）：預設等到有結果；`now` 的閘門不等，沒有結果的標在列和發現上，`open` 不是空的時候結果不完整、不能快取。 */
	gate?: ClaimGate
	/**
	 * 只算這幾條 Rule 的列、缺口和發現，而且不找建議的例子列（交接的範圍，D499）：別的 Rule 的主張有沒有結果都不影響。算出來的列和整份覆蓋裡的同一列相同，除了沒有建議列。
	 */
	rules?: ReadonlySet<string>
}>

// ---- Lifecycle ----

/**
 * 一份 Lifecycle 的模型在覆蓋計算裡要看的結果（{@link lifecycleFacts}）：只留小的摘要，不留 merifold 的 definition 和全部路徑，所以可以
 * 依 `model` 的 digest 快取很多份（{@link FACTS_CACHE_SIZE}），Lifecycle 超過 `lifecycle-check.ts`、`derived-paths.ts` 的 64 份快取時，
 * 新的索引也不必重算每一份。
 */
export type LifecycleFacts = Readonly<{
	/** `checkLifecycle` 的 `status`。 */
	status: LifecycleCheck['status']
	/** 衍生路徑的 `status`（`complete`、`truncated`、`unavailable`）。 */
	derived: DerivedPathsStatus
	/** 衍生路徑上出現的公開事件、狀態 key（編譯名稱，D337）。 */
	events: ReadonlySet<string>
	states: ReadonlySet<string>
	/** `verifyAssertions` FAIL 的 assertion 的 `path`（編譯結果裡的路徑）。 */
	failing: readonly (readonly string[])[]
}>

/** 一份 Lifecycle 在覆蓋計算裡要看的東西（{@link lifecycleView}）。 */
export type LifecycleView = Readonly<{
	deleted: boolean
	facts: LifecycleFacts
	/** 內容合法時的模型（錨點換成編譯名稱、顯示用）。 */
	model?: LifecycleModel
	/** 必要、而且 FAIL 的 assertion（顯示用的名稱：assertion 的 `key`，不在根的機器上時前面加上機器的 `key` 和 `/`）。 */
	necessaryFailures: readonly string[]
	/** 必要、在 guard 之下沒有查完的 assertion（D568；沒有時沒有這個欄位）。 */
	necessaryUndecided?: readonly string[]
	/**
	 * 綁定目前行為投影 digest 的豁免 Decision 的 ID（D278、D323；好幾份時用逗號分開），有 `necessaryFailures`、而且每一個都有豁免涵蓋時才有。
	 */
	waiver?: string
}>

/** {@link lifecycleFacts} 依 digest 快取幾份（摘要很小，遠多於 Lifecycle 檢查本身的快取）。 */
const FACTS_CACHE_SIZE = 4096
const factsCache = new Map<string, LifecycleFacts>()

/** 測試用：清掉 {@link lifecycleFacts} 的快取。 */
export function clearCoverageCaches(): void {
	factsCache.clear()
}

/**
 * 一份 Lifecycle 內容（存放的元素格式）的 {@link LifecycleFacts}。內容不合法時是 `invalid`（只會出現在繞過服務的檔案），不快取；否則依
 * 編譯出的 Config 的 digest 快取（改 `key` 或說明不改變 Config，D337）。`derivedOptions` 只給測試調整衍生路徑的上限（給了就不快取）。
 */
export function lifecycleFacts(data: unknown, derivedOptions?: DerivedPathOptions): LifecycleFacts {
	const model = lifecycleModelOf(data)
	if (!model) return { status: 'invalid', derived: 'unavailable', events: new Set(), states: new Set(), failing: [] }
	const digest = lifecycleDigest(model.compiled.config)
	const hit = derivedOptions === undefined ? factsCache.get(digest) : undefined
	if (hit) {
		factsCache.delete(digest)
		factsCache.set(digest, hit)
		return hit
	}
	const check = checkLifecycle(data)
	const derived = deriveLifecyclePaths(model.compiled.config, derivedOptions)
	const facts: LifecycleFacts = {
		status: check.status,
		derived: derived.status,
		events: new Set(derived.visited.events),
		states: new Set(derived.visited.states),
		failing: (check.assertions?.results ?? []).filter(result => result.status === 'fail').map(result => [...result.path]),
	}
	if (derivedOptions === undefined) {
		factsCache.set(digest, facts)
		while (factsCache.size > FACTS_CACHE_SIZE) factsCache.delete(factsCache.keys().next().value!)
	}
	return facts
}

/**
 * 標成必要（assertion 元素的 `necessary: true`，D323）而且 FAIL 的 assertion（排序）。FAIL 的 `path` 用 `assertionKey` 換成編譯結果的
 * key，和編譯結果的必要標示（`lifecycle-compile.ts` 的 `data.assertions`）對照，顯示時換成元素的 `key`。
 *
 * `guards` 是這份 Lifecycle 的 guard 抽象（W-05，11 §7.4〔共識：D405〕）：做完時改看 guard 之下的結論，原本 FAIL、guard 之下每個組合都
 * 成立的改列資訊，不算；原本成立、guard 之下不成立的算。沒有做完時照原本的分析。結論要看不知道會不會發生的事件的（`incomplete`，D568）不是 FAIL，不算；另外看
 * {@link necessaryAssertionsUndecided}。
 */
export function necessaryAssertionFailures(data: unknown, facts: LifecycleFacts, guards?: GuardAbstraction): readonly string[] {
	return necessaryNames(data, failingAssertions(facts, guards))
}

/** FAIL 的 assertion（編譯結果裡的路徑），guard 之下有結論的照 guard 之下的。 */
function failingAssertions(facts: LifecycleFacts, guards: GuardAbstraction | undefined): readonly (readonly string[])[] {
	// guard 之下沒有結論的（巢狀 `defs`、沒有做完的）照原本的結果。
	return guards?.applied
		? [...facts.failing.filter(path => !guards.assertions.has(path.join('/'))), ...[...guards.assertions].flatMap(([path, status]) => status === 'fail' ? [path.split('/')] : [])]
		: facts.failing
}

/** 標成必要、在 guard 之下沒有查完的 assertion（排序，D568）：檢查沒有完成，不能說沒有必要的 assertion FAIL。 */
function necessaryAssertionsUndecided(data: unknown, guards: GuardAbstraction | undefined): readonly string[] {
	return necessaryNames(data, [...guards?.assertions ?? []].flatMap(([path, status]) => status === 'incomplete' ? [path.split('/')] : []))
}

/** 這些 assertion（編譯結果裡的路徑）裡標成必要的，換成顯示用的名稱，排序。 */
function necessaryNames(data: unknown, paths: readonly (readonly string[])[]): readonly string[] {
	const model = lifecycleModelOf(data)
	const marks = model?.compiled.data.assertions
	if (!model || !marks) return []
	const names = new Set<string>()
	for (const path of paths) {
		const name = assertionKey(path)
		if (Object.hasOwn(marks, name)) names.add(name.split('/').map(model.displayName).join('/'))
	}
	return [...names].sort()
}

/** 一份 Lifecycle 資源的 {@link LifecycleView}。 */
export function lifecycleView(resource: IndexedResource, decisions: CoverageDecisionSource = NO_COVERAGE_DECISIONS): LifecycleView {
	return viewWith(resource, lifecycleFacts(resource.data), decisions)
}

function viewWith(resource: IndexedResource, facts: LifecycleFacts, decisions: CoverageDecisionSource, guards?: GuardAbstraction): LifecycleView {
	const model = lifecycleModelOf(resource.data)
	const waiver = model && waiversOf(model, failingAssertions(facts, guards), decisions(resource.id).flatMap(decision => decision.kind === 'waive' && decision.digest === model.digest ? [decision] : []))
	const undecided = necessaryAssertionsUndecided(resource.data, guards)
	return { deleted: resource.deleted, facts, ...(model ? { model } : {}), necessaryFailures: necessaryAssertionFailures(resource.data, facts, guards), ...(undecided.length > 0 ? { necessaryUndecided: undecided } : {}), ...(waiver === undefined ? {} : { waiver }) }
}

/** 證明靠到有 `definedBy` 又被挑的名詞（Predicate、這個結果的 `effect`，或選到它的條件讀到，11 §7.4）：實際挑到的值可能和算的不同。 */
function restsOnComputedPicks(world: ExpressionWorld, subject: InvariantSubject): boolean {
	const picks = computedPicks(world)
	return predicateReads(world, subject.predicate, picks).length > 0 || outcomeReads(world, subject.operation, subject.outcome, picks)
}

/** 必要的 assertion 的位置，和 `lifecycle.assertion_failed` 的位置相同（元素 ID 的指標，D353）。 */
export function necessaryAssertionPointers(data: unknown): readonly string[] {
	const machines = isRecord(data) && isRecord(data.machines) ? data.machines : {}
	return Object.entries(machines).flatMap(([machine, declared]) => isRecord(declared) && isRecord(declared.assertions)
		? Object.entries(declared.assertions).flatMap(([assertion, element]) => isRecord(element) && element.necessary === true ? [jsonPointer(jsonPointer(jsonPointer('/machines', machine), 'assertions'), assertion)] : [])
		: [])
}

/** 涵蓋全部必要 assertion FAIL 的豁免（`waives` 綁定的都是目前的 digest）；沒有 FAIL、或有一個沒有涵蓋到就是 undefined。一個 FAIL 有好幾份涵蓋時取第一份。 */
function waiversOf(model: LifecycleModel, failing: readonly (readonly string[])[], waives: readonly Extract<CoverageDecision, { kind: 'waive' }>[]): string | undefined {
	const marks = model.compiled.data.assertions ?? {}
	const ids = new Set<string>()
	for (const path of failing) {
		if (!Object.hasOwn(marks, assertionKey(path))) continue
		const { pointer } = model.compiled.locateConfigPath(path)
		const covering = waives.find(({ covers }) => covers.includes(pointer))
		if (!covering) return undefined
		ids.add(covering.id)
	}
	return ids.size === 0 ? undefined : [...ids].join(', ')
}

const INVARIANT_CLAIM = (target: string) => `The anchored ${target} is on a path derived from the Lifecycle model (11 §7.5), the Lifecycle check (the model check and the assertion check) finished, and no necessary assertion fails unless waived (D279). This is derived-path evidence: no assertion is linked to this Rule (D261) and no product test has run.`
const ANCHORED_EVENT_MARK = 'The anchored event is on a path derived from the Lifecycle model, and the Lifecycle assertion check finished with no failing assertion in this Lifecycle.'
const REPLAY_MARK = 'The Scenario\'s eventPath replayed on the Lifecycle model from its initial state.'

/**
 * invariant 錨點連到 Predicate 時「例子表都成立」的結果（W-03g1；11 §6〔共識：D312、D327、D355〕），{@link computeCoverage} 從整個 Workspace 的例子列彙整：
 * - `position`、`demonstrates`：範圍裡 Predicate 成立的列數，依進來的方式分開；
 * - `violated`：範圍裡 Predicate 不成立的列（已知矛盾）；`unfinished`：依 `demonstrates` 進來、求不出 Predicate 的列（未完成）；`excluded`：依位置進來、求不出
 *   Predicate、被排除的列數（資訊）；`incomplete`：求值超過上限或預算的列數；`outOfRange`：求 Predicate 時依賴的公式超出範圍的列數；
 * - `contradictions`：Predicate 和它依賴的公式、Predicate 上有已知矛盾的定義（整個 Workspace 的例子列，不論在不在這個範圍；加上這些定義的抽樣和範圍檢查
 *   找到的矛盾，W-03g2；D355 第 3 點）。
 * - `unchecked`：一次計算共用的求值預算用完、有 Scenario 的列沒有檢查，或閉包裡有定義超過主張數量的上限（`claim-plan.ts`）沒有檢查，所以「沒有已知矛盾」沒有查完（D276 的
 *   檢查沒有完成）。
 * - `sampling`：錨點寫了 `assume` 時，在 `assume` 下抽樣的結果（W-03g2，D368）；沒有寫、編譯不過或預算用完時沒有。
 */
export type InvariantExamples = Readonly<{
	predicate: string
	predicateKey?: string
	position: number
	demonstrates: number
	violated: readonly string[]
	unfinished: readonly string[]
	excluded: number
	incomplete: number
	outOfRange: number
	contradictions: readonly string[]
	unchecked?: boolean
	/** Predicate 的閉包、`assume` 或 `effect` 之後的證明有主張還沒有結果（D499）：`pending` 還在算，`unavailable` 算過沒有結果。 */
	undecided?: 'pending' | 'unavailable'
	sampling?: AnchorSamplingVerdict
	/** 錨在操作上的 invariant 在 `effect` 之後的證明（D464 (2)、D495，`operation-conclusions.ts`）：沒有做（不證、預算用完）時沒有。 */
	proof?: ConclusionVerdict
}>

/** invariant 錨點連到 Predicate 時，範圍裡的列數（依位置進來、求不出 Predicate 而被排除的不算）。0 就是範圍是空的（11 §6〔推得：D276、D327、D355〕）。 */
export function invariantScopeSize(examples: InvariantExamples): number {
	return examples.position + examples.demonstrates + examples.violated.length + examples.unfinished.length + examples.incomplete + examples.outOfRange
}

/** 抽樣通過的證據多出來的假設（11 §6〔共識：D368〕）：樣本不是在錨定處觀察到的資料，`assume` 是作者對那裡的資料的假設。 */
export const INVARIANT_SAMPLED_ASSUMPTION = 'The assume of the anchor states what holds for the data at the anchored place; the samples are random valid inputs that satisfy it, not data observed there (the model has no data).'

/** 例子列的值的假設（11 §6〔共識：D355〕、18 §2.1〔共識：D464〕）：`eventPath` 上的值不變；受測的操作照 `effect` 改值。 */
export const EXAMPLE_VALUES_ASSUMPTION = 'The example values are taken as unchanged along the eventPath; the operation under test changes them as its effects say (the model has no data).'

/** 錨在操作上的 invariant 例子一致的證據的假設（D464）：沒有衍生路徑的條件，只有例子列的值的假設。 */
/** 例子一致的證據的假設（11 §6〔共識：D355〕：模型不含資料，D263），加上衍生路徑的假設。 */
export const INVARIANT_EXAMPLES_ASSUMPTIONS: readonly string[] = Object.freeze([
	EXAMPLE_VALUES_ASSUMPTION,
	...LIFECYCLE_ANALYSIS_ASSUMPTIONS,
])

export const OPERATION_INVARIANT_ASSUMPTIONS: readonly string[] = Object.freeze([EXAMPLE_VALUES_ASSUMPTION])

/**
 * 錨在操作上的 invariant 照 `effect` 證明或抽樣時多出來的假設（D464 (2)、D495 (1)）：前提是合成選到這個結果的情況：決策表選到它（只有文字的錨點投影掉，任何值都可能），
 * 而且操作之前的快照上它觸發的事件依序都可用，或決策表選到的結果的事件不可用、換成這個結果（D463 (3)、D493 (2)、D494）；讀到的決策表輸出照表算（值落在表給它的
 * 區域裡，這些輸入上表都有單一答案，由輸出算出的名詞就是那個輸出，D468）；讀到的 Lifecycle 狀態只取可達的狀態。
 */
export const OPERATION_INVARIANT_PROOF_ASSUMPTION = 'The inputs are those for which the composed outcome is the anchored outcome: the condition and permission Rules select it (text-only anchors are projected out: any value is possible; no such input falls where a table that could change the outcome has no single answer), and in the state before the operation its triggered events are all available in order, or an event of the outcome the tables select is unavailable and replaces it with this one (D463, D493, D494); the Predicate holds before the operation. Decision table outputs read lie in the region the table gives each value, no such input is left without a single answer by those tables (a gap or a contradiction), and a noun defined by an output equals it (D468); Lifecycle states read are limited to reachable ones.'

/** {@link OPERATION_INVARIANT_PROOF_ASSUMPTION}，Predicate 讀到操作回傳（`returns`）或系統挑（`choices`，D524）的名詞時：它的值只屬於這一次呼叫，證明沒有用「操作前就成立」的前提（`operation-conclusions.ts`）。 */
export const OPERATION_INVARIANT_RETURNED_ASSUMPTION = OPERATION_INVARIANT_PROOF_ASSUMPTION.replace('the Predicate holds before the operation.', 'the Predicate reads a noun the operation returns or the system picks in it, whose value belongs to that one call, so nothing is assumed about the Predicate before the operation.')

/** 證明用到系統挑的值的限制時多出來的假設（D524）：挑的值符合限制；用到哪幾條寫在主張裡（{@link picksText}）。 */
export const OPERATION_INVARIANT_PICKS_ASSUMPTION = 'The value the system picks is any value that meets the limits named in the claim (the choice Rules of the outcome and fresh); nothing else is assumed about it, and inputs for which no value meets them are reported on the operation (operation.choice_impossible) (D524).'

/**
 * 證明用到的 `fresh` 的型別的值會用完時（enum、`boolean`、上下限都有寫的整數、值夠少的文字）多出來的假設（D556 (7)、D564 (4)）：只和清單現在的識別值比，沒有看以前挑過、後來移除的。證據的層級不變。
 */
export const OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION = 'The values of a fresh noun can run out (an enum, a boolean, an integer with min and max, or a text whose pattern and maxLength allow few values), and values picked before are not looked at: a value whose item was removed from the list since counts as one the system may pick again (D556).'

/** 證明用到的 `fresh` 是值有限、但是至少有 2 的 63 次方個的文字時多出來的假設（17 §5.3〔共識：D564 (4)〕）。只看一次呼叫時證據的層級不變。 */
export const OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION = 'The values of a fresh text that its pattern or maxLength limits are limited in number, but there are at least 2^63 of them, so they are treated as never running out (D564).'

/** 證明用到的 `fresh` 是算不出有幾個值的文字（樣式太複雜）時多出來的假設（17 §1.1〔共識：D564 (4)〕）：只看一次呼叫時照用不完的做，層級不變。 */
export const OPERATION_INVARIANT_UNCOUNTED_PICKS_ASSUMPTION = 'How many values the pattern of a fresh text allows could not be counted, because the pattern is too complex, so they are treated as never running out (D564).'

/** 成立的 invariant 讀到系統挑的名詞時，主張多寫的一句：對哪些挑法成立、靠哪幾條限制（D524、D523）；`sampled` 是主張本身只抽樣過。 */
function picksText(world: ExpressionWorld, picks: PickPremise | undefined, sampled: boolean): string {
	if (picks === undefined) return ''
	const shown = (id: string) => world.keyOf(id) ?? id
	const nouns = picks.nouns.map(shown).join(', ')
	const limits = [
		...picks.rules.map(({ rule, predicate }) => `the Predicate ${shown(predicate)} of the choice Rule ${rule}`),
		...picks.fresh.map(({ noun, lists }) => `${shown(noun)} is fresh, so it differs from every identity ${lists.map(shown).join(', ')} already has and from the other fresh values added there in the same call`),
	]
	if (limits.length === 0) return ` The system picks ${nouns}, and ${sampled ? 'the samples take any value for it' : 'this holds for every value it could pick'}, whether or not the value meets a limit (D524).`
	return ` The system picks ${nouns}, and ${sampled ? 'the samples take only values that meet' : 'this holds for every value that meets'} these limits; values that break them are not covered: ${limits.join('; ')} (D524).`
}

/** {@link OPERATION_INVARIANT_PROOF_ASSUMPTION}，Predicate 讀到的全部只屬於這一次呼叫時（D521）：同樣沒有用「操作前就成立」的前提。 */
export const OPERATION_INVARIANT_CALL_ASSUMPTION = OPERATION_INVARIANT_PROOF_ASSUMPTION.replace('the Predicate holds before the operation.', 'the Predicate reads nothing but values that belong to this one call (params no outcome of the operation changes, and what is computed from them), so nothing is assumed about the Predicate before the operation (D521).')

/**
 * 一個錨點在 Lifecycle 欄的格子，和它是不是依據（invariant 錨點，D279）。`view` 是錨點所在的 Lifecycle（不存在時是 `undefined`）。
 * invariant 錨點連到 Predicate 時（`anchor.predicate`），D279 的第二個條件換成 `examples` 的結果（D312 第 4 點；`examples` 是 undefined 表示 Predicate 解析不到，
 * 或不是 Predicate）。純函式。
 */
export function anchorCell(anchor: LifecycleAnchor, view: LifecycleView | undefined, examples?: InvariantExamples, predicateDeleted = false): Readonly<{ cell: CoverageLifecycleCell; evidence?: CoverageEvidence }> {
	const target = typeof anchor.event === 'string' ? { event: anchor.event } : { state: anchor.state!, ...(anchor.member ? { member: anchor.member } : {}) }
	const linked = anchor.kind === 'invariant' && anchor.predicate !== undefined
	const base = { lifecycleId: anchor.lifecycleId, kind: anchor.kind, ...target, ...(linked ? { predicate: anchor.predicate } : {}) }
	// 衍生路徑在 ID 名稱模式的 Config 上算（D337）：錨點的元素 ID 換成編譯名稱再比。
	const visited = view !== undefined && (typeof anchor.event === 'string' ? view.facts.events.has(lifecycleCompiledName(anchor.event)) : view.model !== undefined && view.facts.states.has(view.model.compiledStateKey(target as { state: string; member?: readonly string[] })))
	// 檢查標示（只有 event 錨點）：錨定的事件在衍生路徑上，檢查完成，沒有任何 assertion FAIL；Lifecycle 已軟刪除時不標。
	const marked = view !== undefined && !view.deleted && typeof anchor.event === 'string' && visited && view.facts.status === 'complete' && view.facts.failing.length === 0
	const cell = (status: CoverageAnchorStatus): CoverageLifecycleCell => ({ ...base, status, ...(marked ? { mark: { source: 'anchored_event_on_derived_path', claim: ANCHORED_EVENT_MARK } } : {}) })
	if (!isDerivableAnchor(anchor)) return { cell: cell(view === undefined ? 'lifecycle_missing' : view.deleted ? 'lifecycle_deleted' : 'listed') }
	if (view === undefined) return { cell: cell('lifecycle_missing') }
	if (view.deleted) return { cell: cell('lifecycle_deleted') }
	if (view.facts.status === 'invalid') return { cell: cell('lifecycle_invalid') }
	// 不在列出的路徑上：衍生路徑完整時是真的不在；被截斷（預算或案例數上限）或沒有衍生時，是預算用完、沒有查完，照 D276 算檢查沒有完成。
	const missed: CoverageAnchorStatus = view.facts.derived === 'complete' ? 'not_on_derived_path' : 'check_incomplete'
	if (anchor.kind === 'permission') return { cell: cell(visited ? 'event_reachable' : missed) }
	if (linked) return predicateDeleted ? { cell: cell('predicate_deleted') } : linkedAnchorCell(anchor, view, visited, missed, cell, examples)
	if (view.facts.status !== 'complete') return { cell: cell('check_incomplete') }
	if (!visited) return { cell: cell(missed) }
	if (view.necessaryFailures.length > 0 && view.waiver === undefined) return { cell: cell('necessary_assertion_failed') }
	// 豁免只涵蓋不成立的（D278），沒有查完的照舊是沒有查完。
	if (view.necessaryUndecided) return { cell: cell('check_incomplete') }
	const waived = view.necessaryFailures.length > 0 ? ` The failing necessary assertion(s) ${view.necessaryFailures.join(', ')} are waived by Decision ${view.waiver} (D278).` : ''
	return {
		cell: cell('derived_path_evidence'),
		evidence: { kind: 'invariant_anchor', level: 'structure', lifecycleId: anchor.lifecycleId, ...target, claim: INVARIANT_CLAIM(anchoredTarget(anchor, view)) + waived, assumptions: LIFECYCLE_ANALYSIS_ASSUMPTIONS },
	}
}

function anchoredTarget(anchor: LifecycleAnchor, view: LifecycleView): string {
	return typeof anchor.event === 'string' ? `event ${view.model?.eventKey(anchor.event) ?? anchor.event}` : `state ${view.model?.displayState({ state: anchor.state!, ...(anchor.member ? { member: anchor.member } : {}) }) ?? anchor.state}`
}

/**
 * invariant 錨點連到 Predicate 時的格子（W-03g1；11 §6「invariant 錨點連到 Predicate 時」〔共識：D312、D327、D355〕）：D279 的第一個條件（錨定處在衍生路徑上）和
 * 第三個條件（沒有未豁免的必要 assertion FAIL）照舊，第二個條件換成「Predicate 在例子表上都成立，而且沒有已知矛盾」。依序看：範圍裡有列不成立、Predicate 或它的依賴
 * 上有其他已知矛盾、範圍是空的（列都檢查過）、證明了 `assume` 永遠不成立（D579 (4)）、有主張還沒有結果（D499）、有列沒有檢查完、依 `demonstrates` 進來的列求不出；都沒有才是依據，層級是例子一致，主張寫列數（D312、D355）。
 */
function linkedAnchorCell(anchor: LifecycleAnchor, view: LifecycleView, visited: boolean, missed: CoverageAnchorStatus, cell: (status: CoverageAnchorStatus) => CoverageLifecycleCell, examples: InvariantExamples | undefined): Readonly<{ cell: CoverageLifecycleCell; evidence?: CoverageEvidence }> {
	if (!visited) return { cell: cell(missed) }
	// D279 的第三個條件照字面：「沒有未豁免的必要 assertion FAIL」。D312 第 4 點換掉的是第二個條件（「那份 Lifecycle 的檢查有完成」），所以 assertion 檢查沒有做完時
	// 只看已經得到的 FAIL，不因為檢查沒有完成就不算依據（11 §6〔共識：D312〕）。
	if (view.necessaryFailures.length > 0 && view.waiver === undefined) return { cell: cell('necessary_assertion_failed') }
	if (!examples) return { cell: cell('predicate_unresolved') }
	if (examples.violated.length > 0) return { cell: cell('predicate_violated') }
	// 在 `assume` 下抽樣找到的反例也是這個 Predicate 的已知矛盾（11 §6〔推得：D327、D361、D368〕）。
	if (examples.sampling?.status === 'counterexample') return { cell: cell('assume_counterexample') }
	if (examples.contradictions.length > 0) return { cell: cell('predicate_contradiction') }
	// 沒有列時，主張算完也不會是依據（只會另外找到矛盾）：直接說沒有列，不說還在檢查。預算用完時不知道有沒有列（沒檢查的列可能在操作之後才走到錨定處），照檢查沒有完成算。
	if (invariantScopeSize(examples) === 0 && examples.unchecked !== true) return { cell: cell('examples_empty') }
	// 前提永遠不成立：別的主張算完也不會是依據，列都成立也一樣（D579 (4)）。
	if (examples.sampling?.status === 'vacuous') return { cell: cell('assume_vacuous') }
	// 還不知道有沒有矛盾：不算依據，也不算沒有依據（列標 `undecided`）。
	if (examples.undecided !== undefined) return { cell: cell(examples.undecided === 'pending' ? 'checks_pending' : 'checks_unavailable') }
	// 範圍裡有列沒檢查完，或預算用完、別的 Scenario 的列沒檢查（可能有 Predicate 依賴上的矛盾沒發現）：檢查沒有完成（D276）。
	if (examples.incomplete > 0 || examples.unchecked === true) return { cell: cell('check_incomplete') }
	if (examples.unfinished.length > 0) return { cell: cell('examples_unfinished') }
	const waived = view.necessaryFailures.length > 0 ? ` The failing necessary assertion(s) ${view.necessaryFailures.join(', ')} are waived by Decision ${view.waiver} (D278).` : ''
	const rows = examples.position + examples.demonstrates
	const excluded = examples.excluded > 0 ? ` ${examples.excluded} row(s) at the anchored place cannot compute the Predicate and are left out (D355).` : ''
	const claim = `Examples agree: the Predicate ${examples.predicateKey ?? examples.predicate} holds on ${rows} example row(s) (${examples.position} at the anchored ${anchoredTarget(anchor, view)} along their event sequence or state, ${examples.demonstrates} from Scenarios that demonstrate this Rule and have no position on the Lifecycle), and the Predicate and the formulas it reads have no known contradiction (D312, D327, D355). The anchored place is on a path derived from the Lifecycle model and no necessary assertion fails unless waived (D279).`
	const details = `${excluded}${waived}`
	const place = typeof anchor.event === 'string' ? { event: anchor.event } : { state: anchor.state!, ...(anchor.member ? { member: anchor.member } : {}) }
	// 錨點寫了 `assume`、滿足它的樣本上 Predicate 都成立：層級是抽樣通過（D368）。沒有樣本滿足 `assume`、或抽樣沒有做完時維持例子一致（validate 另外列診斷）。
	if (examples.sampling?.status === 'passed') {
		const counts = examples.sampling.counts
		const skipped = counts.samples - counts.checked
		const sampledClaim = `Sampled: the Predicate ${examples.predicateKey ?? examples.predicate} holds on ${sampledOn(examples.sampling)}, the ones that satisfy the assume of this anchor${skipped > 0 ? ` (${counts.unmet} did not satisfy it and were discarded${counts.failed + counts.limited > 0 ? `, ${counts.failed + counts.limited} could not compute the Predicate` : ''})` : ''}; this is sampling, not a proof (D368). ${claim}${details}`
		return {
			cell: cell('sampled_under_assume'),
			evidence: { kind: 'invariant_anchor', level: 'sampled', lifecycleId: anchor.lifecycleId, ...place, predicate: examples.predicate, claim: sampledClaim, assumptions: [INVARIANT_SAMPLED_ASSUMPTION, ...INVARIANT_EXAMPLES_ASSUMPTIONS] },
		}
	}
	return {
		cell: cell('examples_consistent'),
		evidence: { kind: 'invariant_anchor', level: 'examples', lifecycleId: anchor.lifecycleId, ...place, predicate: examples.predicate, claim: `${claim} Nothing was sampled or proved.${details}`, assumptions: INVARIANT_EXAMPLES_ASSUMPTIONS },
	}
}

// ---- 決策表 ----

/**
 * 決策表通過檢查器（見檔頭「通過檢查器」）時回傳主張，否則 `undefined`。`table` 是 Rule 的 `decisionTable`（可能是繞過服務的
 * 不合法內容）。
 */
export async function passingDecisionTableClaim(table: unknown, expression: unknown, context: DecisionTableContext): Promise<string | undefined> {
	return (await decisionTableFacts(table, expression, context)).claim
}

/**
 * 一張決策表在覆蓋裡要看的結果：通過檢查器時的主張（{@link passingDecisionTableClaim}），和檢查器證明到不了、或在這個 hit policy 下不會生效的規則（主張目標的
 * 「經證實走不到」，D455 第 (1) 點；分析沒有完成時是空的）。
 */
type DecisionTableFacts = Readonly<{ claim?: string; unreachable: ReadonlySet<string> }>

async function decisionTableFacts(table: unknown, expression: unknown, context: DecisionTableContext): Promise<DecisionTableFacts> {
	if (validateDecisionTable(table, '', localDefinitionTypes(expression)).length > 0) return { unreachable: new Set() }
	const stored = table as StoredDecisionTable
	const check = await checkDecisionTable(stored, context)
	const analysis = check.analysis
	const unreachable = new Set(analysis && analysis.status !== 'incomplete' ? [...analysis.unreachable ?? [], ...analysis.ineffective ?? []] : [])
	// 錨點或決策表所在的 Lifecycle 已軟刪除時不算驗證依據（11 §6〔推得：D264、D257〕）；其他 warning（例如讀的名詞已軟刪除）照樣算，「通過檢查器」
	// 只看缺口和矛盾。引用解析不到、有 error 時沒有分析結果，自然不算。
	if (!analysis || check.findings.some(finding => finding.code === 'decision_table.lifecycle_deleted')) return { unreachable }
	return passesDecisionTableChecker(analysis) ? { claim: decisionTableClaim(analysis, stored.hitPolicy), unreachable } : { unreachable }
}

/**
 * 沒有缺口、沒有矛盾，而且可能的值域不是空的〔推得：D264，PR #111 review〕：可能的組合是 0 個（例如全部宣告成不可能）的表什麼都沒說，不算
 * 依據。沒有缺口時每個可能的輸入都有規則回答。`incomplete` 時缺口或矛盾不知道，不算。
 */
export function passesDecisionTableChecker(analysis: DecisionTableAnalysisView): boolean {
	return analysis.status !== 'incomplete' && analysis.gap.exists === false && analysis.contradiction.exists === false && analysis.possible !== undefined && analysis.possible.length > 0
}

/** 依據的假設（設計第三版 §3.10）：欄各自獨立取值。 */
export const DECISION_TABLE_ASSUMPTIONS: readonly string[] = Object.freeze([
	'Each column takes its values independently: no relation between formulas, or between a Lifecycle and the other columns, is inferred, so gaps may be over-reported but none is missed.',
])

/** 表有 Lifecycle 欄時（P1-33，11 §7.4〔共識：D263〕）：缺口和 guard 只看可達的組合；Lifecycle 已軟刪除時缺口看全部的狀態（D579 (2)）。 */
export const REACHABLE_LIFECYCLE_ASSUMPTION = 'Columns that read a Lifecycle take only the state combinations that Lifecycle reaches (the members of one Lifecycle are related through its reachable snapshots); when that check did not finish, or the Lifecycle is deleted (for gaps), every declared state counts.'
/** 表讀兩份不同的 Lifecycle 時（18 §2.1〔共識：D282〕）。 */
export const CROSS_LIFECYCLE_ASSUMPTION = 'The reachable states of two different Lifecycles are multiplied directly: no relation between the two is inferred, so findings may be over-reported but none is missed.'

/** 一張表的假設說明：固定的一條，有 Lifecycle 欄時加上可達組合的一條，讀兩份不同的 Lifecycle 時再加上 D282 的一條。 */
export function decisionTableAssumptions(table: unknown): readonly string[] {
	const inputs = isRecord(table) && Array.isArray(table.inputs) ? table.inputs : []
	const lifecycles = new Set(inputs.flatMap(column => isRecord(column) && isRecord(column.source) && typeof column.source.lifecycleId === 'string' ? [column.source.lifecycleId] : []))
	if (lifecycles.size === 0) return DECISION_TABLE_ASSUMPTIONS
	return Object.freeze([...DECISION_TABLE_ASSUMPTIONS, REACHABLE_LIFECYCLE_ASSUMPTION, ...(lifecycles.size > 1 ? [CROSS_LIFECYCLE_ASSUMPTION] : [])])
}

function decisionTableClaim(analysis: DecisionTableAnalysisView, hitPolicy: string): string {
	// 只在到不了的狀態組合上有缺口的表（P1-33，D263）：寫明缺口只算可達的組合。
	const reachableOnly = analysis.reachable?.status === 'complete' && analysis.reachable.declared?.gap.exists === true
	return `The decision table checker (exact box algebra over the declared input domains${analysis.status === 'fallback' ? ', with the solver deciding gaps and contradictions because the table exceeds the box budget' : ''}) found no gap and no contradiction under the ${hitPolicy} hit policy: every possible input is answered${reachableOnly ? '; the only unanswered inputs use Lifecycle state combinations that are never reached, which do not count (D263)' : ''} (11 §8).`
}

// ---- 計算 ----

const SCENARIO_CLAIM = 'A Scenario demonstrates this node (a declared relation, D84); the Scenario has not been executed.'
const ACCEPTED_CLAIM = (id: string) => `A person with the finalize permission accepted other verification evidence in review (Decision ${id}), bound to this node's current content (D278).`

/**
 * 一份索引上和 Decision、選項無關的結果（{@link indexCacheOf}）：Lifecycle 的摘要、每張決策表的檢查結果、重放成功的 Scenario 格。索引照
 * Git tree 快取（P1-04），同一份索引反覆算覆蓋（矩陣和 `readiness`）時不重跑檢查器；索引不再被引用時一起回收（和 `nodeDigests` 相同）。
 */
type IndexCache = Readonly<{
	lifecycles: ReadonlyMap<string, IndexedResource>
	facts: Map<string, LifecycleFacts>
	tables: Map<string, Promise<DecisionTableFacts>>
	replayed: ReadonlySet<string>
	examples: { rows?: Promise<ExampleAnalyses>; found?: Promise<WorkspaceExamples> }
}>

/**
 * 整個 Workspace 的例子表的結果（W-03g1，{@link workspaceExamples}）：每個 Scenario 的分析（和 validate 同一份判斷，`examples-check.ts` 的 `analyzeExamples`）、
 * 每筆連到 Predicate 的 invariant 錨點的範圍（{@link InvariantExamples}，以 `<Rule ID>/<位置>` 為 key），每一列算到的東西（邊界覆蓋），和每一列對主張目標的結果
 * （D455 第 (1) 點）。
 */
type WorkspaceExamples = Readonly<{
	scenarios: ReadonlyMap<string, ExamplesAnalysis>
	invariants: ReadonlyMap<string, InvariantExamples>
	facts: readonly ExampleRowFacts[]
	targets: ExampleTargetIndex
}>

/** 例子表求值的結果，還沒有看主張（{@link exampleAnalyses}）：`scenarios` 是每個 ID 的第一份，`all` 是每一份檔案的。 */
type ExampleAnalyses = Readonly<{ scenarios: ReadonlyMap<string, ExamplesAnalysis>; all: readonly ExamplesAnalysis[]; context: ReturnType<typeof indexExamplesContext> }>

/**
 * 跑一次整個 Workspace 的例子表（每份索引一次）：沒有軟刪除、有例子表的 Scenario，依檔案順序（和 validate 相同，所以預算用完的地方也相同），共用一份和一次 validate 同樣
 * 大小的求值預算（設計第三版 §3.11）。同一個 ID 有好幾份 Scenario 檔時用第一份。只求值、不用等證明，所以只要這一段的讀取（Rule 的例子、規格 mutation）不受主張有沒有結果影響
 * （D499）。
 */
async function exampleAnalyses(index: DerivedIndex, budget = EXAMPLES_VALIDATE_BUDGET): Promise<ExampleAnalyses> {
	// 只為操作的結果目標合成結果（D491 (2)）另外一份同樣大小的預算，validate 和這裡的 `budget` 用完在同一列。
	const context = indexExamplesContext(index, {}, { invariants: true, collectFacts: true, budget: { remaining: budget }, outcomeTargetBudget: { remaining: budget } })
	// 和 validate 跑同樣的 Scenario 檔、同樣的順序（同一個 ID 有好幾份檔案時每一份都跑），預算用完的位置才相同；結果用每個 ID 的第一份。
	const scenarios = new Map<string, ExamplesAnalysis>()
	const analyses: ExamplesAnalysis[] = []
	const breathe = breather()
	for (const resource of index.resources) {
		if (resource.kind !== 'scenario' || resource.deleted || !Object.hasOwn(resource.data, EXAMPLES_FIELD)) continue
		const analysis = await analyzeExamples(resource.data, false, context)
		analyses.push(analysis)
		await breathe()
		if (!scenarios.has(resource.id)) scenarios.set(resource.id, analysis)
	}
	return { scenarios, all: analyses, context }
}

/** 例子表的結果加上每筆 invariant 錨點的範圍和主張（{@link WorkspaceExamples}）；`gate` 等結果時，主張算不出來丟出 `ClaimRunError`；`rules` 只算這幾條 Rule 的錨點。 */
async function workspaceExamples(index: DerivedIndex, { scenarios, all: analyses, context }: ExampleAnalyses, gate: ClaimGate = claimGate('wait'), rules?: ReadonlySet<string>): Promise<WorkspaceExamples> {
	// 已知矛盾所在的定義（公式、Predicate），整個 Workspace 的例子列（D355 第 3 點：不論在不在範圍裡）。
	const contradicted = new Set<string>()
	for (const analysis of analyses) {
		for (const finding of analysis.findings) if (finding.kind === 'knownContradiction' && finding.example?.definition !== undefined) contradicted.add(finding.example.definition)
	}
	// 預算用完、有列沒有檢查：「沒有已知矛盾」查不完，連到 Predicate 的錨點都不能算依據（保守：沒有檢查的列可能讀任何定義）。
	const unchecked = analyses.some(analysis => analysis.budgetExhausted)
	const world = context.world
	const invariants = new Map<string, InvariantExamples>()
	// 抽樣和範圍檢查（W-03g2）：每筆錨點的 Predicate 的閉包裡的定義各自的結果，和寫了 `assume` 的錨點在 `assume` 下的抽樣。和 validate 是同一份結果、同一個上限
	// （`claim-plan.ts` 的主張數量，D499）：validate 查完的這裡就有，超過上限沒檢查的算檢查沒有完成。
	const within = async <T>(subject: ClaimSubject, holder: string, path: string, check: () => Promise<T | undefined>): Promise<T | undefined | 'skipped' | 'pending' | 'unavailable'> => {
		const look = gate.look(world, subject, { node: holder, path })
		return look === 'ready' ? check() : look === 'outside' ? 'pending' : look
	}
	const breathe = breather()
	const counted = (anchor: Readonly<{ rule: string }>) => rules === undefined || rules.has(anchor.rule)
	/** 還在算的比算過沒有結果的優先寫：等一下就可能有答案。 */
	const undecidedOf = (found: readonly unknown[]): Pick<InvariantExamples, 'undecided'> => found.includes('pending') ? { undecided: 'pending' } : found.includes('unavailable') ? { undecided: 'unavailable' } : {}
	// 錨在操作上的 invariant（D463、D464）：範圍的計算一樣；不在 `assume` 下抽樣（D368 的抽樣只開給 Lifecycle 的錨點，D491 (1)）。照 `effect` 的證明在範圍算完之後
	// （見下面）。
	for (const anchor of indexInvariantAnchors(index).operations().filter(counted)) {
		const closure = closureOf(world, [anchor.predicate])
		const predicateKey = world.keyOf(anchor.predicate)
		const contradictions = new Set([...closure.definitions].filter(id => contradicted.has(id)))
		invariants.set(anchor.key, { predicate: anchor.predicate, ...(predicateKey === undefined ? {} : { predicateKey }), position: 0, demonstrates: 0, violated: [], unfinished: [], excluded: 0, incomplete: 0, outOfRange: 0, contradictions: [...contradictions].sort(), ...(unchecked ? { unchecked: true } : {}) })
	}
	for (const anchor of indexInvariantAnchors(index).all().filter(counted)) {
		await breathe()
		const closure = closureOf(world, [anchor.predicate])
		const predicateKey = world.keyOf(anchor.predicate)
		const contradictions = new Set([...closure.definitions].filter(id => contradicted.has(id)))
		let unsampled = false
		const looked: unknown[] = []
		for (const id of [...closure.definitions].sort()) {
			const definition = world.definition(id)
			const sampled = await within({ kind: 'definition', id }, definition?.rule ?? anchor.rule, definition?.element.path ?? '', () => checkDefinition(world, id))
			looked.push(sampled)
			if (sampled === 'skipped') unsampled = true
			if (typeof sampled === 'string') continue
			for (const finding of sampled?.findings ?? []) if (finding.kind === 'knownContradiction') contradictions.add(finding.sampling.definition ?? id)
		}
		// 沒有寫 `assume` 的錨點沒有這個主張，不問。
		const assumes = anchorsOf(world.rule(anchor.rule)?.data ?? {})[anchor.index]?.assume !== undefined
		const underAssume = assumes ? await within({ kind: 'anchor', rule: anchor.rule, index: anchor.index }, anchor.rule, `/anchors/${anchor.index}/assume`, () => checkAnchor(world, anchor.rule, anchor.index)) : undefined
		looked.push(underAssume)
		const assumed = typeof underAssume === 'string' ? undefined : underAssume?.verdict
		if (underAssume === 'skipped') unsampled = true
		invariants.set(anchor.key, { predicate: anchor.predicate, ...(predicateKey === undefined ? {} : { predicateKey }), position: 0, demonstrates: 0, violated: [], unfinished: [], excluded: 0, incomplete: 0, outOfRange: 0, contradictions: [...contradictions].sort(), ...(unchecked || unsampled ? { unchecked: true } : {}), ...undecidedOf(looked), ...(assumed ? { sampling: assumed } : {}) })
	}
	const tally = new Map<string, { position: number; demonstrates: number; violated: string[]; unfinished: string[]; excluded: number; incomplete: number; outOfRange: number }>()
	for (const analysis of scenarios.values()) {
		for (const outcome of analysis.invariants) {
			if (!invariants.has(outcome.anchor)) continue
			let counts = tally.get(outcome.anchor)
			if (!counts) tally.set(outcome.anchor, counts = { position: 0, demonstrates: 0, violated: [], unfinished: [], excluded: 0, incomplete: 0, outOfRange: 0 })
			if (outcome.status === 'holds') counts[outcome.via === 'position' ? 'position' : 'demonstrates']++
			else if (outcome.status === 'violated') counts.violated.push(outcome.row)
			else if (outcome.status === 'notEvaluable' && outcome.via === 'position') counts.excluded++
			else if (outcome.status === 'notEvaluable') counts.unfinished.push(outcome.row)
			else if (outcome.status === 'incomplete') counts.incomplete++
			else counts.outOfRange++
		}
	}
	for (const [key, counts] of tally) invariants.set(key, { ...invariants.get(key)!, ...counts })
	// 錨在操作上的 invariant 照 `effect` 的證明（D464 (2)、D495，`operation-conclusions.ts`，和 validate 同一份結果）：依據來自範圍裡的例子列，證明是補上去的
	// （D491 (1)），所以範圍裡沒有列的不證；證明或抽樣通過時層級升上去，有反例、讀到兩個 `effect` 不一致的名詞
	// （D355 (3)），或證明了前提永遠不成立（D579 (4)）時不算依據；超過主張數量的上限、沒有證明時層級照例子一致。
	const lifecycles = indexLifecycleResolver(index)
	for (const anchor of indexInvariantAnchors(index).operations().filter(counted)) {
		await breathe()
		const scope = invariants.get(anchor.key)!
		const subject = invariantScopeSize(scope) === 0 ? undefined : invariantSubject(world, anchor.rule, anchor.index)
		// 讀到在這個操作裡沒有來源的名詞（D528，validate 報 B 級）：證明不知道，會把它當成存著的資料，不採用。
		if (!subject || predicateReads(world, subject.predicate, unsourcedNouns(world, subject.operation)).length > 0) continue
		const checked = await within({ kind: 'invariant', rule: anchor.rule, index: anchor.index }, anchor.rule, `/anchors/${anchor.index}`, () => checkOperationInvariant(world, subject, lifecycles))
		if (checked === undefined || typeof checked === 'string') {
			invariants.set(anchor.key, { ...scope, ...undecidedOf([checked]) })
			continue
		}
		const proof: ConclusionVerdict = checked.verdict
		const contradiction = proof.status === 'counterexample' || (proof.status === 'skipped' && proof.reason === 'conflict')
		// 靠到有 `definedBy` 又被挑的名詞（D523 (2)、D577，validate 報 B 級）：證明不升層級；反例照樣算，有已知矛盾就不是依據（D355 (3)），前提永遠不成立也照樣算，和 validate 報的相同（D579 (4)）。
		if (!contradiction && proof.status !== 'vacuous' && restsOnComputedPicks(world, subject)) continue
		invariants.set(anchor.key, { ...scope, ...(contradiction ? { contradictions: [...new Set([...scope.contradictions, anchor.predicate])].sort() } : {}), proof })
	}
	return { scenarios, invariants, facts: [...scenarios.values()].flatMap(analysis => analysis.facts), targets: indexExampleTargets(scenarios) }
}

/**
 * 例子表一致的檢查標示（W-03g1；11 §6 檢查標示的第四種來源〔推得：D250、D265、D312〕）：Scenario 的例子表做了一致性檢查、至少一列，每一列在公式、決策表和
 * Lifecycle 上都一致（預期欄、路徑上的 guard、落在不可能的組合的檢查和 invariant 錨點的 Predicate 都沒有矛盾、沒有求不出、都有檢查完），而且至少比對了一個值；
 * 例子表讀的 Lifecycle（`eventPath` 或狀態欄）已軟刪除時不標（比照 11 §6「所在的 Lifecycle 已軟刪除時不加檢查標示」）。主張寫出列數和比對了什麼。依位置進來、
 * 求不出 Predicate 而被排除的列只是資訊，不影響標示。
 */
function examplesMark(analysis: ExamplesAnalysis | undefined, lifecycleDeleted: boolean, replayWalked: boolean): CoverageCheckMark | undefined {
	// `eventPath` 走不通或沒有重放完時，Lifecycle 上的一致沒有檢查完（11 §6「在公式、決策表和 Lifecycle 上都一致」）。
	if (!analysis?.usable || analysis.rows.length === 0 || lifecycleDeleted || !replayWalked) return undefined
	// 一致性檢查的建議性診斷（預期欄、guard、不可能的組合和 invariant 錨點的 Predicate 都在這裡）：已知矛盾、未完成、檢查沒有完成都不標；資訊（被排除的列）不影響。
	if (analysis.findings.some(finding => finding.level === 'advisory' && (finding.kind === 'knownContradiction' || finding.kind === 'unfinished' || finding.kind === 'checkIncomplete'))) return undefined
	let expects = 0
	let guards = 0
	let tables = 0
	for (const row of analysis.rows) {
		// 由環境決定的結果的結果欄不比（D578 (3)）：不擋標示，也不算比對了一個值。
		const compared = row.expects.filter(item => item.status !== 'notCompared')
		if (compared.some(item => item.status !== 'consistent') || row.guards.some(item => item.status !== 'consistent') || row.tables.some(item => item.status !== 'consistent')) return undefined
		expects += compared.length
		guards += row.guards.length
		tables += row.tables.length
	}
	const invariants = analysis.invariants.filter(item => item.status === 'holds').length
	if (expects + guards + tables + invariants === 0) return undefined
	return { source: 'examples_consistent', claim: `The examples table's ${analysis.rows.length} row(s) evaluate consistently on the formulas, decision tables and Lifecycle: ${expects} expected value(s), ${guards} guarded event(s) on the eventPath, ${tables} infeasible-combination check(s) and ${invariants} invariant Predicate check(s) agree.` }
}
const indexCaches = new WeakMap<DerivedIndex, IndexCache>()

function indexCacheOf(index: DerivedIndex): IndexCache {
	let found = indexCaches.get(index)
	if (!found) {
		found = {
			lifecycles: new Map(index.resources.filter(item => item.kind === LIFECYCLE_RESOURCE_KIND).map(item => [item.id, item])),
			facts: new Map(),
			tables: new Map(),
			replayed: new Set(checkedScenarioCells(index).map(cell => `${cell.scenarioId}\0${cell.nodeId}`)),
			examples: {},
		}
		indexCaches.set(index, found)
	}
	return found
}

/** {@link exampleAnalyses}，每份索引算一次；失敗的不留著。 */
function indexedAnalyses(index: DerivedIndex): Promise<ExampleAnalyses> {
	const cached = indexCacheOf(index).examples
	if (cached.rows) return cached.rows
	const pending = exampleAnalyses(index)
	cached.rows = pending
	pending.catch(() => {
		if (cached.rows === pending) delete cached.rows
	})
	return pending
}

/** {@link workspaceExamples}，每份索引算一次。失敗的不留著：主張一時沒有結果（`ClaimRunError`）時，下一次重新算。 */
function indexedExamples(index: DerivedIndex): Promise<WorkspaceExamples> {
	const cached = indexCacheOf(index).examples
	if (cached.found) return cached.found
	const pending = indexedAnalyses(index).then(rows => workspaceExamples(index, rows))
	cached.found = pending
	pending.catch(() => {
		if (cached.found === pending) delete cached.found
	})
	return pending
}

/**
 * 整個 Workspace 的例子表的分析（以 Scenario ID 為 key；每份索引算一次，和覆蓋共用同一份、同一份求值預算）。規格 mutation 用它找算到一條 Rule 的列
 * （`spec-mutation.ts`）。
 */
export async function workspaceExampleAnalyses(index: DerivedIndex): Promise<ReadonlyMap<string, ExamplesAnalysis>> {
	return (await indexedAnalyses(index)).scenarios
}

/** 計算整份衍生索引的測試依據覆蓋和追溯矩陣（見檔頭）。 */
export async function computeCoverage(index: DerivedIndex, options: CoverageOptions = {}): Promise<CoverageReport> {
	const decisions = options.decisions ?? NO_COVERAGE_DECISIONS
	const tableContext: DecisionTableContext = { world: indexWorld(index), lifecycles: indexLifecycleResolver(index) }
	const cache = indexCacheOf(index)
	const views = new Map<string, LifecycleView | undefined>()
	// guard 抽象（W-05）：validate 也用，依世界快取；必要 assertion 的結論照 guard 之下的。
	const guards = new Map(await Promise.all([...cache.lifecycles].map(async ([id, resource]) => [id, await indexGuardAbstraction(index, resource)] as const)))
	const viewOf = (id: string): LifecycleView | undefined => {
		if (!views.has(id)) {
			const resource = cache.lifecycles.get(id)
			let facts = resource && cache.facts.get(id)
			if (resource && !facts) cache.facts.set(id, facts = lifecycleFacts(resource.data))
			views.set(id, resource && viewWith(resource, facts!, decisions, guards.get(id)))
		}
		return views.get(id)
	}
	const tableFacts = (key: string, table: unknown, expression: unknown, rule: string): Promise<DecisionTableFacts> => {
		let found = cache.tables.get(key)
		if (!found) cache.tables.set(key, found = decisionTableFacts(table, expression, { ...tableContext, rule }))
		return found
	}
	const replayed = cache.replayed
	const examples = options.examplesBudget !== undefined
		? await workspaceExamples(index, await exampleAnalyses(index, options.examplesBudget), options.gate, options.rules)
		// 只算一部分、或可能不完整的不放進每份索引的快取（例子表求值的那一段照樣共用）。
		: options.gate || options.rules ? await workspaceExamples(index, await indexedAnalyses(index), options.gate, options.rules) : await indexedExamples(index)
	const gate = options.gate ?? claimGate('wait')
	const breathe = breather()
	const world = indexWorld(index)
	const boundaryFacts = collectBoundaryFacts(world, examples.facts)
	const suggestionBudget = { remaining: options.suggestionBudget ?? SUGGESTION_SAMPLING_BUDGET }
	const exampleLifecycles = indexExampleLifecycles(index)
	const scenarioData = new Map<string, IndexedResource>()
	for (const resource of index.resources) if (resource.kind === 'scenario' && !scenarioData.has(resource.id)) scenarioData.set(resource.id, resource)
	const examplesMarks = new Map<string, CoverageCheckMark | undefined>()
	const examplesMarkOf = (scenario: string): CoverageCheckMark | undefined => {
		if (!examplesMarks.has(scenario)) {
			const resource = scenarioData.get(scenario)
			const replay = resource && replayIn(index, resource)
			examplesMarks.set(scenario, examplesMark(examples.scenarios.get(scenario), resource !== undefined && readsDeletedLifecycle(resource.data, exampleLifecycles), replay === undefined || replay.status === 'walked'))
		}
		return examplesMarks.get(scenario)
	}
	const shapesOf = await shapeSamples(index, examples.scenarios)
	const findings: CoverageFinding[] = []
	const rows: CoverageRow[] = []
	const seen = new Set<string>()
	for (const resource of index.resources) {
		if (resource.kind !== 'rule' || !isUuidV7(resource.id) || resourceDeleted(index, resource) || seen.has(resource.id) || (options.rules && !options.rules.has(resource.id))) continue
		seen.add(resource.id)
		await breathe()
		const undecided: ('pending' | 'unavailable')[] = []
		const item = resource.data
		const nodeId = resource.id
		const evidence: CoverageEvidence[] = []
		const marks: CoverageCheckMark[] = []

		const scenarios = scenarioCells(index, nodeId, replayed).map((cell) => {
			const mark = examplesMarkOf(cell.scenarioId)
			return mark ? { ...cell, examplesMark: mark } : cell
		})
		// 層級（〔推得：D265、D306、D312〕）：例子表每一列都一致（有 `examplesMark`），而且列實際求值到這條 Rule 的定義（公式、Predicate 或決策表）時，是例子求值一致；
		// 只是被 `demonstrates`、列只檢查別的定義時是宣告的關係（結構）：標示寫出實際檢查了什麼（D265）。
		for (const cell of scenarios) {
			const checked = cell.examplesMark !== undefined && examples.scenarios.get(cell.scenarioId)?.reached.has(nodeId) === true
			evidence.push({ kind: 'scenario', level: checked ? 'examples' : 'structure', scenarioId: cell.scenarioId, claim: checked ? `${SCENARIO_CLAIM} ${cell.examplesMark!.claim}` : SCENARIO_CLAIM, assumptions: [] })
		}

		const table = Object.hasOwn(item, 'decisionTable') ? await tableFacts(resource.file, item.decisionTable, item.expression, resource.id) : undefined
		if (table) {
			const claim = table.claim
			if (claim !== undefined) {
				evidence.push({ kind: 'decision_table', level: 'proved', claim, assumptions: decisionTableAssumptions(item.decisionTable) })
				marks.push({ source: 'decision_table_checker', claim })
			}
		}

		const lifecycle: CoverageLifecycleCell[] = []
		for (const [position, anchor] of anchorsOf(item).entries()) {
			// 錨在名詞上的錨點在下面（形狀）。
			if (isNounAnchor(anchor)) continue
			// 錨在操作上的錨點（D463）沒有 Lifecycle 欄的格子；它的 invariant 比照狀態和事件上的 invariant 錨點算（11 §6〔推得：D327、D355、D463、D464〕）。
			if (isOperationAnchor(anchor)) {
				const scope = anchor.kind === 'invariant' && anchor.predicate !== undefined ? examples.invariants.get(`${nodeId}/${position}`) : undefined
				if (!scope) continue
				const operationKey = world.operation(anchor.operationId)?.data.key
				const outcomeKey = anchor.outcome === undefined ? undefined : world.outcome(anchor.outcome)?.outcome.key
				const place = `the outcome ${outcomeKey ?? anchor.outcome} of the operation ${typeof operationKey === 'string' ? operationKey : anchor.operationId}`
				if (invariantScopeSize(scope) === 0) {
					findings.push({ kind: 'unfinished', code: 'anchor.invariant_examples_empty', nodeId, nodeKind: 'rule', file: resource.file, path: `/anchors/${position}`, target: scope.predicate, message: `No example row counts for the invariant anchor's Predicate ${scope.predicateKey ?? scope.predicate}: no row tests the operation with the model giving ${place}${scope.excluded > 0 ? ` (${scope.excluded} row(s) test the operation but cannot compute the outcome or the Predicate and are left out)` : ''}. Add an example row whose when names the operation; until then the anchor is not verification evidence (11 §6, D327, D355, D464).` })
					continue
				}
				// 證明了前提永遠不成立：列都成立也不算依據（D579 (4)；validate 報 `anchor.invariant_vacuous`），別的主張算完也一樣。
				if (scope.proof?.status === 'vacuous') continue
				// 依據：範圍裡沒有列不成立、Predicate 和它依賴的定義沒有其他已知矛盾、都檢查完（D327、D355）。
				if (scope.undecided !== undefined && scope.violated.length === 0 && scope.contradictions.length === 0) {
					undecided.push(scope.undecided)
					continue
				}
				if (scope.violated.length > 0 || scope.contradictions.length > 0 || scope.incomplete > 0 || scope.outOfRange > 0 || scope.unchecked === true) continue
				const excluded = scope.excluded > 0 ? ` ${scope.excluded} row(s) test the operation but cannot compute the outcome or the Predicate and are left out (D355).` : ''
				const examplesClaim = `Examples agree: the Predicate ${scope.predicateKey ?? scope.predicate} holds after the operation on ${scope.position} example row(s) that test it with the model giving ${place}, and the Predicate and the formulas it reads have no known contradiction (D327, D355, D464).`
				// 照 `effect` 的證明（D464 (2)、D495）：範圍裡要先有例子列（D491 (1)），證明或抽樣通過時層級升上去，主張和假設寫出前提。
				const proof = scope.proof
				const level = proof?.status === 'proved' ? 'proved' as const : proof?.status === 'sampled' ? (proof.bounded && !proof.bounded.unreached ? 'bounded' as const : 'sampled' as const) : 'examples' as const
				// 讀到回傳的名詞，或讀到的全部只屬於這一次呼叫時，沒有「操作前就成立」的前提。
				const premise = proof === undefined ? 'before' : invariantPremise(world, { operation: anchor.operationId, predicate: scope.predicate })
				const assumed = premise === 'before'
				const picks = proof?.status === 'proved' || proof?.status === 'sampled' ? proof.picks : undefined
				const limited = picks !== undefined && picks.rules.length + picks.fresh.length > 0
				const proofClaim = proof?.status === 'proved'
					? ` Proved: for every valid input that selects ${place}${assumed ? ' and satisfies the Predicate before the operation, the Predicate still holds after' : ', the Predicate holds after'} the outcome's effects, and it has a value for each of them (D361, D464, D495, D539).`
					// 證明成立，只是每一組輸入是不是都挑得到只抽樣過：數字是那次抽樣的。
					: proof?.status === 'sampled' && picks?.reach === 'sampled'
						? ` Sampled: the Predicate ${assumed ? 'still holds' : 'holds'} after the outcome's effects for every picked value that meets the limits, but that there always is such a value was only sampled (${proof.counts.checked} of ${proof.counts.samples} random valid input(s) that select ${place}); this is sampling, not a proof (D361, D464, D495, D524).${proof.bounded ? ` ${boundedText(proof.bounded, 'there is such a value for every such input.')} The size is the one before the operation (D496).` : ''}`
					: proof?.status === 'sampled'
						? ` Sampled: the Predicate ${assumed ? 'still holds' : 'holds'} after the outcome's effects on ${sampledOn(proof)} that select ${place}${assumed ? ' and satisfy it before the operation' : ''}; this is sampling, not a proof (D361, D464, D495).${proof.bounded ? ` ${boundedText(proof.bounded, `the Predicate ${assumed ? 'still holds' : 'holds'} after the outcome's effects for every such input it can be evaluated for.`)} The size is the one before the operation (D496).` : ''}`
						: proof?.status === 'skipped' && proof.fix !== undefined ? ` Nothing was sampled or proved: ${proof.detail}; validate reports it (D530).` : ' Nothing was sampled or proved.'
				evidence.push({ kind: 'invariant_anchor', level, ...(level === 'bounded' && proof?.status === 'sampled' ? { size: proof.bounded!.size } : {}), operationId: anchor.operationId, ...(anchor.outcome === undefined ? {} : { outcome: anchor.outcome }), predicate: scope.predicate, claim: `${examplesClaim}${proofClaim}${picksText(world, picks, proof?.status === 'sampled' && picks?.reach === undefined)}${excluded}`, assumptions: level === 'examples' ? OPERATION_INVARIANT_ASSUMPTIONS : [...OPERATION_INVARIANT_ASSUMPTIONS, assumed ? OPERATION_INVARIANT_PROOF_ASSUMPTION : premise === 'call' ? OPERATION_INVARIANT_CALL_ASSUMPTION : OPERATION_INVARIANT_RETURNED_ASSUMPTION, ...(limited ? [OPERATION_INVARIANT_PICKS_ASSUMPTION] : []), ...([['runsOut', OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION], ['treatedAsEndless', OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION], ['unknown', OPERATION_INVARIANT_UNCOUNTED_PICKS_ASSUMPTION]] as const).flatMap(([supply, assumption]) => picks?.fresh.some(({ noun }) => valueSupply(world.noun(noun)?.type, world.lists) === supply) ? [assumption] : [])] })
				continue
			}
			const scope = anchor.kind === 'invariant' && anchor.predicate !== undefined ? examples.invariants.get(`${nodeId}/${position}`) : undefined
			const result = anchorCell(anchor, viewOf(anchor.lifecycleId), scope, anchor.kind === 'invariant' && anchor.predicate !== undefined && world.definition(anchor.predicate)?.kind === 'predicate' && world.definition(anchor.predicate)!.deleted)
			lifecycle.push(result.cell)
			if (result.cell.status === 'checks_pending') undecided.push('pending')
			else if (result.cell.status === 'checks_unavailable') undecided.push('unavailable')
			if (result.evidence) evidence.push(result.evidence)
			// 範圍是空的（11 §6〔推得：D276、D327、D355〕）：未完成，不論其他條件。
			if (scope && invariantScopeSize(scope) === 0) {
				findings.push({ kind: 'unfinished', code: 'anchor.invariant_examples_empty', nodeId, nodeKind: 'rule', file: resource.file, path: `/anchors/${position}`, target: scope.predicate, message: `No example row counts for the invariant anchor's Predicate ${scope.predicateKey ?? scope.predicate}: no row is at the anchored place${scope.excluded > 0 ? ` (${scope.excluded} row(s) there cannot compute it and are left out)` : ''}, and no Scenario that demonstrates this Rule has a row without a position on the Lifecycle. Add an example row; until then the anchor is not verification evidence (11 §6, D327, D355).` })
			}
		}

		// 形狀（11 §6「形狀的錨點」）：指到的欄位都存在就是依據；每個欄位都有合形狀的範例用到時是例子求值一致。
		const shapes = shapesOf(resource)
		for (const shape of shapes) evidence.push(shapeEvidence(shape, world))

		const found = ruleBoundaryCoverage(world, nodeId, boundaryFacts)
		const uncoveredBoundaries: CoverageFinding[] = []
		const impossible = new Set<UncoveredBoundary>()
		for (const missing of found?.uncovered ?? []) {
			// 建議的例子列（W-03g2）：整份覆蓋共用一份抽樣預算，照 Rule 的順序用；用完之後的邊界不找，標 `suggestionsSkipped`。
			// 還沒有結果的先照一次抽樣的成本扣，才不會把算完之後輪不到的也排進背景。
			const look = options.rules !== undefined || suggestionBudget.remaining <= 0 ? 'skipped' : gate.look(world, { kind: 'boundary', rule: nodeId, missing }, { node: nodeId, path: '' })
			const suggested = look === 'ready' ? await checkBoundarySuggestions(world, nodeId, missing) : look === 'outside' ? 'pending' : look
			suggestionBudget.remaining -= typeof suggested === 'string' ? suggested === 'skipped' ? 0 : DEFAULT_EXPRESSION_SAMPLING.samples : suggested.cost
			// 缺的點全部證明了哪一列都落不上去：不報，也不算進總數（D538）。
			const certain = typeof suggested !== 'string' && suggested.noRow === true && !danglingRefs(world, missing)
			if (certain && suggested.unreachable.length === (missing.kind === 'threshold' ? missing.missing.length : 1)) {
				impossible.add(missing)
				continue
			}
			const finding = boundaryFinding(nodeId, resource.file, missing, world, suggested, certain)
			findings.push(finding)
			uncoveredBoundaries.push(finding)
		}
		const boundaries = found && withoutImpossible(found, impossible)
		const exampleTargets = withBoundaryFindings(ruleExampleTargets(world, nodeId, item, examples.targets, { ...(table ? { unreachableBranches: table.unreachable } : {}), invariantIndexed: key => examples.invariants.has(key), shapes }), uncoveredBoundaries)

		const normalization = ruleNormalization(item, world)
		if (normalization.hint) findings.push({ kind: 'information', code: NORMALIZATION_HINT_CODE, nodeId, nodeKind: 'rule', file: resource.file, path: '/statement', message: normalizationHintMessage(nodeId, normalization.unchecked) })

		const digest = options.nodeDigest?.(nodeId)
		for (const decision of decisions(nodeId)) {
			if (decision.kind === 'accept_as_evidence' && digest !== undefined && decision.digest === digest)
				evidence.push({ kind: 'accepted', level: 'structure', decisionId: decision.id, claim: ACCEPTED_CLAIM(decision.id), assumptions: [] })
		}

		const claims = await claimTargets(index, nodeId, gate)
		const strongestLevel = strongestEvidenceLevel(evidence)
		rows.push({
			nodeId,
			nodeKind: 'rule',
			parent: ruleParentOf(item) ?? '',
			file: resource.file,
			status: evidence.length > 0 ? 'covered' : undecided.length > 0 ? 'undecided' : 'gap',
			...(undecided.includes('pending') ? { checksPending: true as const } : {}),
			...(undecided.includes('unavailable') ? { checksUnavailable: true as const } : {}),
			evidence,
			...(strongestLevel !== undefined ? { strongestLevel } : {}),
			scenarios,
			lifecycle,
			marks,
			...(boundaries ? { boundaries } : {}),
			normalization,
			exampleTargets,
			...(claims.length > 0 ? { claims } : {}),
		})
	}
	const blocking = options.gapsBlock === true
	const gaps: CoverageGap[] = rows.filter(row => row.status === 'gap').map(row => ({
		category: 'coverage_gap',
		code: 'coverage.no_evidence',
		nodeId: row.nodeId,
		nodeKind: row.nodeKind,
		file: row.file,
		blocking,
		message: `The Rule ${row.nodeId} has no accepted verification evidence: no Scenario demonstrates it, it has no decision table that passes the checker, no invariant anchor gives derived-path evidence, no shape anchor names fields that exist, and no Decision accepts other evidence (11 §6, D264).${row.lifecycle.some(cell => cell.status === 'event_reachable') ? ' Its permission anchor only shows that the event is reachable, which is not evidence.' : ''}`,
	}))
	const operations = operationOutcomeRows(index, world, examples.targets)
	return {
		columns: TRACEABILITY_COLUMNS,
		rows,
		operations,
		summary: summarizeCoverage(rows, operations),
		gaps,
		findings,
	}
}

/** 一筆形狀錨點的依據；主張寫出查到什麼、哪些欄位還沒有範例用到。 */
function shapeEvidence(shape: ShapeSamples, world: ExpressionWorld): CoverageEvidence {
	const noun = world.keyOf(shape.anchor.nounId) ?? shape.anchor.nounId
	const fields = shape.fields.map(field => field.name)
	const unused = shape.fields.filter(field => !field.used).map(field => field.name)
	const used = shapeUsed(shape)
	const claim = used
		? `Shape: the noun ${noun} declares ${fields.join(', ')}, and every one of them is given in example data or an example row whose value fits the type (${shape.fixtures.length} example data, ${shape.rows.length} row(s)).`
		: `Shape: the noun ${noun} declares ${fields.join(', ')}. No example data or example row with a valid value gives ${unused.join(', ')}, so only the declaration was checked.`
	return { kind: 'shape', level: used ? 'examples' : 'structure', nounId: shape.anchor.nounId, fields, claim, assumptions: [] }
}

/**
 * 操作的結果目標（11 §6〔共識：D491 (2)〕）：每個沒有軟刪除的操作的每個結果是一個目標，命中和結果由例子列收集（`examples-check.ts`，{@link exampleTargetKey.operationOutcome}）。
 * Rule 上的結果錨點和 `effect` 目標照舊在 Rule 的 `exampleTargets`。
 */
function operationOutcomeRows(index: DerivedIndex, world: ExpressionWorld, rows: ExampleTargetIndex): readonly CoverageOperationRow[] {
	const found: CoverageOperationRow[] = []
	const seen = new Set<string>()
	for (const resource of index.resources) {
		if (resource.kind !== 'operation' || !isUuidV7(resource.id) || seen.has(resource.id)) continue
		seen.add(resource.id)
		const operation = world.operation(resource.id)
		if (!operation || operation.deleted || resourceDeleted(index, resource)) continue
		const counts = emptyTargetCounts()
		const outcomes = operation.outcomes.map((outcome, position): OperationOutcomeTarget => {
			const related = rows.rowsOf(exampleTargetKey.operationOutcome(operation.id, outcome.id), [])
			const result = targetResult(related, false)
			counts[result] += 1
			return { outcome: outcome.id, key: outcome.key, kind: outcome.kind, ...(outcome.source === 'environment' ? { source: 'environment' as const } : {}), path: `/outcomes/${position}`, result, gap: EXAMPLE_TARGET_GAP_RESULTS.has(result), scenarios: scenariosOf(related, result) }
		})
		found.push({ nodeId: operation.id, nodeKind: 'operation', key: typeof operation.data.key === 'string' ? operation.data.key : operation.id, file: resource.file, outcomes, counts, ...(counts.unchecked > 0 ? { incomplete: true as const } : {}) })
	}
	return found.sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0)
}

/**
 * 沒命中、還沒檢查的門檻指向邊界覆蓋的 `example.boundary_uncovered`（11 §6「缺口」〔共識：D455〕：推得出候選輸入時沿用建議的例子列，D347）：同一條 Rule 的 `findings`
 * 裡同一個比較的那一筆帶建議的例子列，目標只標 `boundaryFinding`，不另外複製一份。決策表分支不指（owner 2026-12-19 確認先不附，只指出目標）：儲存格切換點的建議
 * 只讓那一欄落在端點上，其他欄是抽樣填的，不一定命中那個分支。
 */
function withBoundaryFindings(targets: RuleExampleTargets, uncovered: readonly CoverageFinding[]): RuleExampleTargets {
	if (uncovered.length === 0) return targets
	const attach = (target: ExampleTarget): ExampleTarget => {
		if (target.kind !== 'threshold' || (target.result !== 'not_hit' && target.result !== 'unchecked')) return target
		return uncovered.some(finding => finding.path === target.path && finding.target === target.definition) ? { ...target, boundaryFinding: true } : target
	}
	return { ...targets, targets: targets.targets.map(attach) }
}

/** 例子表讀的 Lifecycle（`eventPath` 或狀態欄）有沒有已軟刪除的。 */
function readsDeletedLifecycle(data: JsonObject, lifecycles: ExampleLifecycleLookup): boolean {
	const ids = new Set<string>()
	if (isRecord(data.eventPath) && typeof data.eventPath.lifecycleId === 'string') ids.add(data.eventPath.lifecycleId)
	const table = data[EXAMPLES_FIELD]
	for (const column of isRecord(table) && Array.isArray(table.inputs) ? table.inputs : []) {
		if (isRecord(column) && isRecord(column.source) && typeof column.source.lifecycleId === 'string') ids.add(column.source.lifecycleId)
	}
	return [...ids].some(id => lifecycles(id)?.deleted === true)
}

/**
 * 這個邊界看的值，會不會在 ref 指不到任何一筆的時候算：操作的結果移除清單裡的筆之後，只屬於這一次呼叫的參數的 ref 不檢查（{@link callOnly}，D518 (3)），例子列照樣求操作後的值。
 * 證明的前提是每個 ref 都指得到，這時就推不出哪一列都落不上去（D538）。
 */
function danglingRefs(world: ExpressionWorld, missing: UncoveredBoundary): boolean {
	const { nouns } = closureOf(world, [], columnReferences([boundarySource(world, missing)], ''))
	return [...looseRefNouns(world)].some(([noun, lists]) => nouns.has(noun) && lists.some(list => nouns.has(list)))
}

/** 一個邊界看的是誰的值：比較所在的定義、決策表的欄讀的東西、端點的名詞或公式。 */
function boundarySource(world: ExpressionWorld, missing: UncoveredBoundary): Readonly<{ kind: string; target: string }> {
	if (missing.kind === 'domainEnd') return missing.end
	const { site } = missing
	if (site.kind === 'comparison') return { kind: world.definition(site.definition)?.kind ?? 'formula', target: site.definition }
	const inputs = world.decisionTable(site.table)?.table.inputs
	const column = Array.isArray(inputs) ? inputs.find(item => isRecord(item) && item.id === site.column) : undefined
	const source = isRecord(column) && isRecord(column.source) ? column.source : {}
	const kind = ['noun', 'formula', 'predicate'].find(name => typeof source[name] === 'string') ?? 'noun'
	return { kind, target: String(source[kind]) }
}

const looseRefs = new WeakMap<ExpressionWorld, ReadonlyMap<string, readonly string[]>>()

/** 有某個結果之後不檢查 ref 的名詞，和它的 ref 指到的清單。 */
function looseRefNouns(world: ExpressionWorld): ReadonlyMap<string, readonly string[]> {
	const known = looseRefs.get(world)
	if (known) return known
	const found = new Map<string, readonly string[]>()
	for (const operation of world.operations()) {
		for (const outcome of operation.outcomes) {
			for (const noun of callOnly(world, operation.id, outcomeEffects(world, operation.id, outcome.id))) {
				const lists = refReferences(world.noun(noun)?.type).map(reference => reference.target)
				if (lists.length > 0) found.set(noun, lists)
			}
		}
	}
	looseRefs.set(world, found)
	return found
}

/** 沒有例子的門檻或值域端點（資訊，D328）。`certain` 是 `unreachable` 的那幾個連求不出值的列也落不上去。 */
function boundaryFinding(nodeId: string, file: string, missing: UncoveredBoundary, world: ExpressionWorld, found: BoundarySuggestions | 'skipped' | 'pending' | 'unavailable', certain: boolean): CoverageFinding {
	const suggested = typeof found === 'string' ? undefined : found
	const extra = suggested
		? { ...(suggested.suggestions.length > 0 ? { suggestions: suggested.suggestions } : {}), ...(suggested.unreachable.length > 0 ? { unreachable: suggested.unreachable } : {}) }
		: found === 'pending' ? { suggestionsPending: true as const } : found === 'unavailable' ? { suggestionsUnavailable: true as const } : { suggestionsSkipped: true as const }
	const never = !suggested || suggested.unreachable.length === 0 ? ''
		: certain ? ` No input can be on ${suggested.unreachable.join(', ')} (proved), so no example can cover it.`
			: ` No input can be on ${suggested.unreachable.join(', ')} while everything it is computed with has a value (proved); a row where something has no value may still be on it.`
	if (missing.kind === 'domainEnd') {
		const end = missing.end
		return { kind: 'information', code: 'example.boundary_uncovered', nodeId, nodeKind: 'rule', file, path: end.kind === 'formula' ? end.path : '', target: end.target, message: `No example row that reaches this Rule has the ${end.kind} ${domainEndName(world, end)} ${end.bound === 'absent' ? 'without a value, which its type allows' : `at its declared ${end.bound} ${end.value} (a domain end)`} (11 §6, D328).${never}`, ...extra }
	}
	const site = missing.site
	const what = site.kind === 'comparison' ? `the ${site.operator} comparison in ${world.keyOf(site.definition) ?? site.definition}` : `the decision table cell at ${site.path}`
	return { kind: 'information', code: 'example.boundary_uncovered', nodeId, nodeKind: 'rule', file, path: site.path, target: site.kind === 'comparison' ? site.definition : site.table, message: `No example row is on ${missing.missing.join(', ')} for ${what}, so the examples do not show both sides of this threshold (11 §6, D328).${never}`, ...extra }
}

/** 直接 `demonstrates` 這個節點、沒有軟刪除的 Scenario（依檔案排序，每個 Scenario 一格），重放成功的加上檢查標示。 */
function scenarioCells(index: DerivedIndex, nodeId: string, replayed: ReadonlySet<string>): readonly CoverageScenarioCell[] {
	const cells: CoverageScenarioCell[] = []
	const seen = new Set<string>()
	for (const reference of index.referencesTo(nodeId)) {
		if (reference.relation !== 'demonstrates' || reference.source.kind !== 'scenario' || reference.source.deleted || seen.has(reference.source.id)) continue
		seen.add(reference.source.id)
		cells.push({ scenarioId: reference.source.id, ...(replayed.has(`${reference.source.id}\0${nodeId}`) ? { mark: { source: 'event_path_replay' as const, claim: REPLAY_MARK } } : {}) })
	}
	return cells
}
