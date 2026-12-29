import { matchDecisionTable } from 'bedrock/decision'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { compareDecimals, isDecimalString, localDefinitionTypes, NO_VALUE, validateDecisionTable, valueProblem, type StoredCell, type StoredDecisionTable, type StoredInput, type StoredValue, type ValueType } from './decision-table'
import { compileForCheck, uncompiledReason, type CompiledDecisionTable, type DecisionTableCheck, type LifecycleDomainResolver } from './decision-table-check'
import { compiledName, idOf, literalFor, storedValue, type StoredRegion } from './decision-table-compile'
import { replaySnapshot, replayVisitedStates, eventPathOf, type EventPath } from './event-path'
import { examplesOf, type ExampleRowSource, type StoredExampleColumn, type StoredExamples, type StoredExpectSource, type StoredInputSource } from './examples'
import { exampleColumnInfo, storedToSchemaValue, worldOutputs, type ExampleColumnInfo, type ExampleLifecycleLookup, type ExampleValueType } from './examples-columns'
import { closureOf, evaluateMemoized, prepareEffect, prepareEvaluation, type CompiledReplacement, type CompileLimits, type EffectApplication, type EffectTrace, type EvaluationMemo, type EvaluationOutcome, type EvaluationPlainValue, type EvaluationValue, type PreparedEffect, type PreparedEvaluation, type ReadTarget } from './expression-compile'
import { effectReferences, ruleEffects, type ExpressionReference, type RuleEffect } from './expression-format'
import { droppedTypeNote, type ExpressionWorld, type WorldDecisionTable } from './expression-world'
import type { InvariantAnchor, InvariantAnchorIndex, OperationInvariantAnchor } from './invariant-anchors'
import { definedByOf } from './defined-by'
import { definitionGraph, graphNodeName } from './definition-graph'
import { callOnly, CLASH_REASONS, pairHolds, refConnected, resizedLists } from './effect-values'
import type { LifecycleModel, LifecycleStateRef } from './lifecycle-model'
import { holdsRefSet, listIntegrityProblems, type IntegrityList, type IntegrityStep } from './list-integrity'
import { listClash, mergedListEntry } from './list-map'
import { compiledNamesToIds, fieldValueType, holdsInnerList, isRichType, mayLack, onlyIfOf, onlyIfText, refReferences, richValueProblem, sameRichValue, sameTypedValue, typedValueRelation, type StoredEnumType, type StoredField, type StoredListType, type StoredNounType, type StoredScalarType } from './noun-type'
import { exampleTargetKey, type ExampleCheckResult, type ExampleRowTargets, type ExampleTargetCheck } from './example-targets'
import { columnsLookedAt, decidingOperations, operationColumnOf, outcomeOutputsOf, rowOperations } from './operation-table'
import { jointEffect, operationAnchoredRules, operationUnderTest } from './operation-under-test'
import { chosenNouns, operationChoices, outcomeEventsRepaired, outcomeRepaired, outcomeReturns, returnedNouns, type StoredOutcome, type StoredOutcomeEvent } from './operation'
import { choiceRules, freshUses, predicateReads } from './operation-choices'
import { cellHas } from './cell-classes'
import { columnReferences, outputsRead } from './output-reads'
import { dataVersionsOf, type DataVersions } from './text-patterns'
import { conditionDefined } from './definedness'
import { TRUE } from './stored-conditions'
import { answersAllow, covers, candidateRows, derivedKeys, derivedGuards, fireEvents, lifecycleReach, leadsTo, lifecycleTriggers, replacementsFrom, resolveFromCandidates, stateAt, type BeforeCandidates, type GivenState, type LifecycleReach } from './operation-lifecycle'
import { nounsInCondition, sourceAtState } from './state-values'

/**
 * 例子表的 validate 和一致性檢查（W-03f；11 §2「例子表」、§7.4「各診斷的歸屬」〔共識：D276、D312、D314、D327、D371〕〔推得：D276、D312、D314〕，
 * 設計第三版 §3.1、§3.7、§3.9，D110、D257、D318、D333、D345 第 5 點、D354、D356）。
 *
 * **validate**（牽涉其他資源，照 D110：error 擋 merge、warning 只警告；Scenario 已軟刪除時 error 降成 warning，D257）：
 *
 * | 診斷 | 等級 | 什麼時候 |
 * | --- | --- | --- |
 * | `example.column_missing` | error | 欄的來源不存在 |
 * | `example.column_kind` | error | 種類不對：輸入欄指向的不是名詞、名詞沒有型別；預期欄指向的不是那一種定義或輸出 |
 * | `example.column_deleted` | warning | 來源已軟刪除（公式、Predicate、輸出是所在的 Rule 實際上已刪除） |
 * | `example.lifecycle_missing`、`example.member_missing` | error（Lifecycle 已軟刪除時 member 不存在是 warning） | 狀態欄的 Lifecycle、member 不存在 |
 * | `example.lifecycle_deleted` | warning | 狀態欄的 Lifecycle 已軟刪除 |
 * | `example.state_missing` | error（Lifecycle 已軟刪除時 warning） | 狀態欄的值不是那台 FSM 的狀態 |
 * | `example.value_invalid` | error | 值的型別或 scale 不對、enum 值不屬於那個名詞、list 的欄位不對、一定有值的欄寫了 `null`（D498 (1)）（預期欄也檢查型別，不檢查範圍） |
 * | `example.input_out_of_range` | error | 輸入超出名詞的範圍（D314、D318；list 超過 `maxItems` 也算） |
 * | `example.column_kind` | error | 輸入欄讀受測的操作會回傳（`returns`）、沒有 `definedBy` 的名詞：操作前沒有它的值（D515） |
 * | `example.fixture_type` | error | 範例資料的名詞不是這個欄的名詞（D333；範例資料不存在、已刪除是 validate 的一般規則） |
 * | `example.operation_multiple` | error | `when` 的 ref 指到兩個以上的操作（受測的操作最多一個，D464 (1)、D490 (1)；位置是 `/when`） |
 * | `example.operation_missing` | error | 結果欄、after 欄讀受測的操作，`when` 的 ref 卻沒有指到操作（D464、D490；`when` 一個 ref 都沒有是寫入拒絕） |
 * | `example.created_lifecycle_state` | error | 受測的操作有結果 `creates` 一份 Lifecycle，例子表又有那份 Lifecycle 的狀態欄或 `eventPath`（D493 (3)：建立之前主體還不存在；位置是狀態欄的 `source` 或 `/eventPath`） |
 *
 * **一致性檢查**（D241 的建議性診斷，`level: 'advisory'`，帶 D265 的 `kind`；Scenario 已軟刪除、或例子表有 error 時不做）：每一列照設計第三版 §3.1——
 * 綁定輸入（範例資料換成值、狀態欄的狀態）、編譯（預期欄的定義和決策表的欄用到的定義，名稱用 ID 衍生的名稱）、求值（公式和 Predicate；決策表用 bedrock
 * 的 match，Lifecycle 欄的值來自狀態欄，或 `eventPath` 重放到那一刻的快照）、重放（路徑上每個有 guard 的條件事件，用那一刻的快照和這一列的值求那張表，
 * 決策要產生這個事件）、比對：
 *
 * | 診斷 | 種類 | 什麼時候 |
 * | --- | --- | --- |
 * | `example.mismatch` | 已知矛盾 | 預期和算出的值不同（`layer` 是 `formula`、`predicate`、`decision`）；決策產生的條件事件和 Scenario 的路徑不同（`layer: 'lifecycle'`）；系統挑的值不符合限制（`layer: 'operation'`，D524）；路徑經過由操作觸發的事件，這一列的值卻不在推出的 guard 裡（`layer: 'operation'`，D463 (4)） |
 * | `example.infeasible` | 已知矛盾 | 這一列落在決策表宣告的不可能的組合裡（D371：不可能的組合是值域之外，不是「沒有規則」） |
 * | `formula.result_out_of_range` | 已知矛盾 | 輸入都在範圍內時公式算出超出宣告範圍的結果（D314） |
 * | `example.not_evaluable` | 未完成 | 預期求不出值：缺輸入（閉包裡的名詞不是這個表的輸入欄）、除以 0、用到沒給的值（D498 (1)）、決策表的 Lifecycle 欄沒有狀態、這一列落在決策表的矛盾裡；路徑上的 guard 缺輸入時每個 guard 事件合併成一筆（D381） |
 * | `example.decision_gap` | 未完成 | 這一列的條件組合沒有規則處理 |
 * | `example.evaluation_incomplete` | 檢查沒有完成 | 求值或決策表的檢查用完預算，或超過編譯、求值的上限（例如 list 的項目數超過 `maxListItems`） |
 * | `example.model_unverifiable` | 未完成 | 結果欄、after 欄「已表達、模型不可驗」（D455 (3)、D464 (1)）：預期的結果是算出的結果的 `whenExists`（17 §8.5），after 的名詞列在結果的 `changes` 或 `returns`、卻沒有 `effect` 算它，或擋住結果的只有文字的錨點（D489 (1)） |
 * | `example.effect_out_of_range` | 已知矛盾 | 操作前的值都在範圍內，`effect` 算出的操作後的值超出名詞的範圍或不符合參照完整性（D314 比照公式） |
 * | `example.list_order` | 資訊 | 預期和算出的值相同，只有沒宣告 `ordered` 的清單順序不同（11 §2「順序和相同」）：算一致，提醒可能漏了宣告 |
 * | `example.effect_conflict` | 已知矛盾 | 同一個結果的兩筆 `effect` 對同一個名詞算出不同的值（D464 (2)）；list 名詞只比兩筆都改的欄位（D495 (2)），一筆移除、另一筆改同一個項目也是（設計 docs/rfc/research/logic-extension.md §4.2）。模型上的比對在 `operation-conclusions.ts`（`effect.conflict`），兩邊都報 |
 *
 * **受測的操作的結果和 after**（建模擴充第 5 步；11 §2、§7.4〔共識：D464、D490〕，`operation-under-test.ts`）：`when` 的 ref 指到的操作是受測的操作，
 * 例子列的輸入是操作前的值和 `params`（一般的名詞輸入欄）；`eventPath` 描述操作之前的情境，路徑上的值照 D355 不變。模型算 actual，例子列手填的值只當 expected：
 * - **結果**照 D463 (3) 合成（和 `operation-composition.ts` 同一套規則）：錨在操作上的每條 `condition`、`permission` Rule，Predicate 不成立時給錨點的 `outcome`；
 *   有結果輸出的決策表照它對這一列的決定（操作欄的值是受測的操作）。有任何失敗時取 `outcomes` 順序最前面的；全部通過時是唯一的 `success`，好幾個 `success` 由表決定。
 *   求不出的錨點（只有文字、缺輸入）排在已知的失敗前面時求不出結果。
 * - **由環境決定的結果**（`source: "environment"`，D578 (3)）：列的結果欄填了它、模型算出的不是它時，當成外部系統這次回了它：結果欄不比（`notCompared`），
 *   事件、`changes`、`effect` 都照它算。它的事件不能發生而換成別的結果時是不符。模型自己算出它時（別的結果換成它）照一般的比對。
 * - **事件不可用時換結果**（D463 (3)、D493 (2)，建模擴充第 6 步，`operation-lifecycle.ts`）：合成出的結果觸發的事件在操作之前的快照不可用時，換成 `whenUnavailable`；
 *   同一份 Lifecycle 的好幾個事件照 `events` 的順序依序判斷，不同的 Lifecycle 各自從操作之前的快照判斷（D494）。
 *   操作之前的快照〔推得：D493〕：有那份 Lifecycle 的狀態欄時是和它們相容的可達快照，沒有時是 `eventPath` 走完的快照，都沒有時是全部的可達快照；在每個候選的
 *   快照都可用才算可用、都不可用才算不可用；有的可用有的不可用時，每個候選快照各自換結果，全部換成同一個結果才算得出，否則求不出（`example.not_evaluable`；
 *   11 §6「只有不影響換成哪個結果時才算得出」）。同一個結果 `creates` 那份 Lifecycle 時從初始狀態判斷（D493 (3)）。
 * - **操作後的快照**（D493 (1)(3)）：受測的操作觸發的事件讓那份 Lifecycle 從操作之前的快照（`creates` 時從初始狀態）照順序往前走；操作後讀那份 Lifecycle 的狀態
 *   （after 欄的定義、讀狀態的表）讀這個快照，候選的快照走完不只一個狀態時求不出。錨在這個快照的狀態上的 invariant 算列經過的快照（依位置），用操作後的值求。
 * - **路徑上由操作觸發的事件**〔推得：D463 (4)、D493 (4)〕：`eventPath` 經過由操作觸發的事件時，照推出的 guard 判斷這一列在那一步的值會不會觸發它（操作的參數、
 *   只有文字的錨點投影掉）：不會是已知矛盾，缺輸入照 D381 每個事件合併成一筆未完成。
 * - **after** 跟著算出的結果：不在那個結果的 `changes` 裡的名詞等於操作前的值；在 `changes` 裡、有 `effect`（錨在這個操作、這個結果上的 `effect` 錨點所在 Rule 的
 *   `expression.effects`）的照 `effect` 算（list 名詞的 `map` 每一筆各自算；好幾筆 `effect` 改同一個 list 時以欄位為單位合併，每個欄位取改它的 `effect`，沒有 `effect` 改的欄位照抄，D495 (2)；有 `edit` 或整份換掉時先合成一個再算），沒有 `effect` 的是「已表達、模型不可驗」。有 `definedBy` 的名詞用操作後的值重算定義
 *   （D468）。不符是已知矛盾（`example.mismatch`）。
 * - **回傳的名詞**（結果的 `returns`，邏輯格式擴充 3a，docs/rfc/research/logic-extension.md §4.1、D515）：有 `definedBy` 的操作前、操作後都照定義算，和一般由定義算出的名詞相同（不看是哪個結果回傳的）。
 *   沒有 `definedBy` 的只在算出的結果回傳它時有值，照 `effect` 算，沒有 `effect` 時和 `changes` 一樣是
 *   「已表達、模型不可驗」；算出的結果沒有回傳它時 after 是「沒有」，不拿操作前的值頂替，讀到它的定義和 invariant 求不出來（可以不給的名詞當成沒有值）。
 * - **系統自己挑的名詞**（結果的 `choices`，邏輯格式擴充 3c，docs/rfc/research/logic-extension.md §4.3、D524 (7)）：列把實際挑到的值寫在輸入欄。算出的結果沒有挑它的列一定寫 `null`（型別一定有值的也可以寫），
 *   寫了值是不符；有挑它的寫 `null`（型別一定有值時）、不符合錨在這個結果上的 `choice`，或 `fresh` 的值已經在那份清單裡，也是不符（位置是列的那一格 `/examples/rows/<n>/values/<欄 ID>`）。
 *   求不出是哪個結果時不判斷；結果挑它、例子表卻沒有它的欄時，每個名詞合併成一筆未完成。
 * - 決策表的操作欄（`{ operation: true }`）的值是受測的操作：給齊輸入的表（D380）和預期欄的決策照樣算。
 * - **錨在操作上的 invariant**〔推得：D327、D355、D463、D489 (1)、D455 (3)〕：`when` 是那個操作、而且算出的結果等於錨點的 `outcome` 的列落在錨定處（手填的結果不決定範圍；由環境決定的結果例外，當成外部系統回了它，D578 (3)）；
 *   求不出結果的列依位置排除，列成資訊（`example.invariant_out_of_scope`，D355 (2)）。Predicate 用操作後的值求（「某個結果之後一定成立」）。
 *
 * - 已知矛盾附上這一列的 `source` 和提示（D345 第 5 點、D356）：`requirement` 提示先檢查公式或需求本身，`derived` 提示先檢查例子；不判定誰對，歸屬不變。
 * - 位置是列的 JSON pointer（預期欄是 `/examples/rows/<n>/expect/<欄 ID>`），另外帶 `example.row`（列 ID）、`column`、`layer`；改 `key` 不改變。公式、Predicate 上的
 *   矛盾另外帶 `definition`（矛盾所在的定義），覆蓋判斷「Predicate 和它的依賴上沒有已知矛盾」用（11 §6〔共識：D355〕）。
 *
 * **invariant 錨點的 Predicate**（W-03g1；11 §6「invariant 錨點連到 Predicate 時」〔共識：D312、D327、D355〕、§7.4，`invariant-anchors.ts`）：呼叫端給了
 * {@link ExamplesContext.invariants} 時，每一列也求範圍內的錨點的 Predicate——落在錨定處的列（`eventPath` 重放經過的每個快照、事件錨點看路徑上有沒有那個事件；
 * 狀態欄寫的狀態），和 Scenario `demonstrates` 錨點所在的 Rule、在那份 Lifecycle 上沒有位置的列：
 *
 * | 診斷 | 種類 | 什麼時候 |
 * | --- | --- | --- |
 * | `example.invariant_violated` | 已知矛盾 | Predicate 不成立（D327 第 2 點；依 `demonstrates` 進來的列見下面） |
 * | `example.invariant_out_of_scope` | 資訊 | 依位置進來的列求不出 Predicate：排除，不算進範圍（D355 第 2 點） |
 * | `example.not_evaluable` | 未完成 | 依 `demonstrates` 進來的列求不出 Predicate（D355 第 2 點） |
 * | `example.evaluation_incomplete` | 檢查沒有完成 | 求 Predicate 時超過上限或預算（11 §7.4） |
 * | `formula.result_out_of_range` | 已知矛盾 | 求 Predicate 時它依賴的公式算出超出宣告範圍的結果（D314） |
 *
 * - 位置是列（`/examples/rows/<n>`），`example` 帶 `rule`、`anchor`（錨點在 Rule 的 `anchors` 裡的位置）、`definition`（Predicate）、`lifecycle` 和 `via`
 *   （`position` 或 `demonstrates`）。同一列同一個 Predicate 只求一次。
 * - 依 `demonstrates` 進來的列 Predicate 不成立也算已知矛盾〔推得：D327、D355〕：D327 把這些列放進「例子表都成立」的範圍，D327 第 2 點又寫明連到錨點的 Predicate
 *   不成立不是未完成。
 * - 這些診斷只看這個 Scenario 和錨定在它的位置上、或它 `demonstrates` 的 Rule，所以只看幾個資源的驗證讀得到（`focused.ts`）；範圍是空的（整個 Workspace 都沒有列）
 *   要看全部的 Scenario，在覆蓋裡報（`coverage.ts`）。
 */

export type ExampleFindingLayer = 'formula' | 'predicate' | 'decision' | 'lifecycle' | 'operation'

/**
 * 一致性檢查的附加資訊：哪一列、哪個欄、哪一層，以及列的來源和提示（D345 第 5 點、D356）。`budgetExhausted`：一次 validate 共用的總預算用完，
 * 這一列和之後的列沒有檢查（`example.evaluation_incomplete` 的一種；其他的來自每一列的決定性上限，兩次算出來相同）。merge 比對新已知矛盾時，
 * 只有這一種讓那張表的矛盾不算新造成的（D483 (3)）。
 */
export type ExampleFindingDetail = Readonly<{ row?: string; rows?: readonly string[]; column?: string; table?: string; layer?: ExampleFindingLayer; event?: string; source?: ExampleRowSource; hint?: string; definition?: string; rule?: string; anchor?: number; lifecycle?: string; operation?: string; outcome?: string; via?: InvariantScopeVia; budgetExhausted?: true }>

/** 列怎麼進 invariant 錨點的範圍（D327）：落在錨定處，或 Scenario `demonstrates` 錨點所在的 Rule、在那份 Lifecycle 上沒有位置。 */
export type InvariantScopeVia = 'position' | 'demonstrates'

/** 一列對一筆 invariant 錨點的結果：Predicate 成立、不成立、求不出、超過上限或預算、讀到已知矛盾的值（依賴的公式超出範圍，或 `effect` 給的操作後的值超出範圍、兩筆算得不同）。 */
export type InvariantRowStatus = 'holds' | 'violated' | 'notEvaluable' | 'incomplete' | 'outOfRange'

export type InvariantRowOutcome = Readonly<{ anchor: string; predicate: string; row: string; via: InvariantScopeVia; status: InvariantRowStatus }>

/**
 * 一列求值時實際算到的東西（覆蓋的邊界覆蓋用，11 §6〔共識：D328〕；呼叫端給 {@link ExamplesContext.collectFacts} 時才收）：讀到的公式和 Predicate（`definitions`；裡面沒有比較、
 * 或比較因為短路沒有算到時也在），和它們各自（包括引用的定義）讀到的名詞和讀到時的值（操作後求的是操作後的值）、算到的比較（定義、位置、明細的索引、兩邊的值；after 的值經過 `effect` 時，兩者都包括 `effect` 算那個值時讀到的）、決策表的欄在這一列的值、輸入的名詞的值和求出的公式值。
 */
export type ExampleRowFacts = Readonly<{
	row: string
	definitions: ReadonlyMap<string, ReadonlyMap<string, readonly unknown[]>>
	comparisons: readonly Readonly<{ definition: string; path: string; item?: number; left: string | boolean; right: string | boolean }>[]
	tables: ReadonlyMap<string, ReadonlyMap<string, unknown>>
	nouns: ReadonlyMap<string, unknown>
	formulas: ReadonlyMap<string, ExampleValue>
	/** 預期欄和算出的值一致的公式、Predicate（規格 mutation 的測試向量用，`spec-mutation.ts`）。 */
	expected: readonly string[]
	/** 預期欄和決策一致的輸出：那張表 match 的輸入和那個輸出（`bedrock/decision` 的寫法，規格 mutation 的測試向量用）。 */
	decided: readonly Readonly<{ table: string; inputs: Readonly<Record<string, unknown>>; outputs: Readonly<Record<string, unknown>> }>[]
}>

/**
 * 一個 Scenario 的例子表的完整結果（{@link analyzeExamples}）。`usable` 是例子表沒有 validate 的 error、Scenario 沒有刪除，有做一致性檢查；`budgetExhausted` 是一次
 * validate 共用的預算在這個 Scenario 用完，有列沒有檢查；`reached` 是列實際求值到的定義（公式、Predicate，連同它們依賴的）和 match 過的決策表所在的 Rule（證據層級用，D265）。
 * `targets` 是每一列命中的主張目標和它的檢查（D455 第 (1) 點，`example-targets.ts`；和 `facts` 一樣只在 {@link ExamplesContext.collectFacts} 時收，預算用完、沒有檢查的列也有一筆）。
 */
export type ExamplesAnalysis = Readonly<{ findings: readonly ExamplesFinding[]; usable: boolean; budgetExhausted: boolean; reached: ReadonlySet<string>; rows: readonly ExampleRowResult[]; invariants: readonly InvariantRowOutcome[]; facts: readonly ExampleRowFacts[]; targets: readonly ExampleRowTargets[]; /** 受測的操作，和列真的算出的結果（{@link RowsSelecting}；{@link ExamplesContext.collectFacts} 時不算）。 */ selected?: RowsSelecting }>
/**
 * 證明一個結果選得到的列（D531）：受測的操作，和檢查時真的算出的結果。只有為結果欄、after 欄或錨在操作上的 invariant 合成過的列；預期欄寫的、外部系統決定的不算。
 *
 * 主張（`operation-conclusions.ts` 的前提）問的是有沒有「合法輸入」選到它，所以列要是同一種輸入才算數，不確定就不算。主張的每一項前提，列這樣保證：
 * - **值合乎名詞的型別和範圍、ref 指得到**：例子表有 error 就不檢查；範例資料不合法時，讀到它的求值和 match 會拒絕，算不出結果。
 * - **由定義算出的名詞、決策表的輸出照定義算**：這種名詞不能當輸入欄，合成一律照定義和表算。
 * - **合成、換結果**：算出結果的條件都求得出，可能擋在前面的來源都有答案；事件可不可用在每個可能的快照上都一樣才換得出結果。
 * - **狀態走得到**：同一份 Lifecycle 的狀態欄要一起落在某個可達的快照（{@link candidateRows}）；快照列不出來時不算。
 * - **不在宣告不可能的組合裡**：操作自己的決策表，和主張的條件讀到輸出的上游表（{@link outputsRead}）。照宣告寫到的欄判斷，那些欄沒有值時不算。其他表的宣告不看，主張也不看（11 §7.4），而且
 *   只看幾個資源的驗證不一定讀得到它們。
 *
 * 另外，列有別的矛盾（`eventPath` 走不通、違反 invariant、公式超出範圍等，預期欄和算出的不同除外）時也不算：主張不管這些，但那一列寫錯了，不拿來當證據。
 */
export type RowsSelecting = Readonly<{ operation: string; outcomes: ReadonlySet<string> }>

export type ExamplesFinding = Diagnostic & Readonly<{ level: 'error' | 'warning' | 'advisory'; kind?: DiagnosticKind; target?: string; example?: ExampleFindingDetail }>

/** 範例資料（validate 只需要它的名詞和值；不存在時是 undefined，由一般規則報）。 */
export type ExampleFixture = Readonly<{ deleted: boolean; noun?: string; value: unknown }>

export type ExamplesContext = Readonly<{
	world: ExpressionWorld
	lifecycles: ExampleLifecycleLookup
	/** 決策表的 Lifecycle 欄的解析（和決策表的檢查相同）。 */
	lifecycleDomains: LifecycleDomainResolver
	fixture: (id: string) => ExampleFixture | undefined
	/** 其他種類的資源（種類不對的訊息用）：不是名詞、定義、輸出、Lifecycle 時的種類。 */
	kindOf?: (id: string) => string | undefined
	/** 編譯好的決策表（呼叫端可以依表 ID 快取）；沒給時每次編譯。 */
	compiledTable?: (tableId: string) => Promise<DecisionTableCheck>
	/** 編譯的上限（預設是 `bedrock/expression` 的預設；只給測試調小）。 */
	limits?: CompileLimits
	/**
	 * 一次 validate 共用的求值預算（設計第三版 §3.11）：每次求值和 match 扣一單位，用完時之後的列沒有檢查，回報檢查沒有完成（11 §7.4）。呼叫端在同一次 validate
	 * 的每個 Scenario 傳同一個物件；沒給時不限。
	 */
	budget?: { remaining: number }
	/** 連到 Predicate 的 invariant 錨點（W-03g1）：給了才求範圍內的錨點的 Predicate（見檔頭）。 */
	invariants?: InvariantAnchorIndex
	/** 收集每一列算到的比較和值（{@link ExampleRowFacts}，覆蓋的邊界覆蓋用），和每一列命中的主張目標（{@link ExampleRowTargets}，D455 第 (1) 點）。 */
	collectFacts?: boolean
	/** 編譯公式和 Predicate 時換掉的定義（規格 mutation 重新檢查例子列時用，`spec-mutation.ts`）。 */
	replace?: CompiledReplacement
	/**
	 * 只為覆蓋多算的結果的合成（操作的結果目標，D491 (2)）用的預算：列沒有結果欄、after 欄，validate 不合成它的結果時，覆蓋另外合成；這些求值扣這份，不扣 `budget`，
	 * 所以 validate 和覆蓋的預算用完在同一列。用完之後這種列只有操作的結果目標算還沒檢查，Rule 上的目標不受影響。沒給時不限。
	 */
	outcomeTargetBudget?: { remaining: number }
	/** 這一次計算（一次 validate、一次覆蓋）共用的求值結果（{@link EvaluationMemo}）：跟著 context 一起丟掉，不留在索引上。沒給時不記。 */
	evaluations?: EvaluationMemo
}>

/** 一次 validate 的求值預算（單位是一次求值或一次 match；數值是實作細節）。 */
export const EXAMPLES_VALIDATE_BUDGET = 200_000

/** 列的來源的提示（D345 第 5 點、11 §6〔推得：D345、D356〕）。 */
export function exampleSourceHint(source: ExampleRowSource): string {
	return source === 'requirement'
		? 'The row\'s expected values come from the requirements (source: requirement): check the formula or the requirement first.'
		: 'The row\'s expected values were derived (source: derived): check the example first.'
}

/** 一張表編譯成可以 match 的樣子（validate 通過、引用都解析得到）；沒有時是編譯不出來的原因。 */
export async function compileTableForExamples(table: WorldDecisionTable, world: ExpressionWorld, lifecycles: LifecycleDomainResolver): Promise<DecisionTableCheck> {
	const rule = world.rule(table.rule)
	if (!rule || validateDecisionTable(table.table, '', localDefinitionTypes(rule.data.expression)).length > 0)
		return { findings: [{ level: 'invalid', code: 'decision_table.not_valid', path: '/decisionTable', message: 'The decision table is not valid (changed outside specdesk?); validate reports why.' }] }
	return compileForCheck(table.table as unknown as StoredDecisionTable, { world, lifecycles, rule: table.rule }, '/decisionTable')
}

/** 欄的解析和值的檢查（validate 的 error 和 warning）：`checkExamples` 和 `exampleRowResults` 共用同一份判斷。 */
function prepareExamples(data: JsonObject, examples: StoredExamples, scenarioDeleted: boolean, context: ExamplesContext): Readonly<{ findings: readonly ExamplesFinding[]; columns: ReadonlyMap<string, ColumnEntry>; usable: boolean }> {
	const findings: ExamplesFinding[] = []
	const add = (level: 'error' | 'warning', code: string, path: string, message: string, target?: string) => findings.push({ level: scenarioDeleted && level === 'error' ? 'warning' : level, code, path, message, ...(target ? { target } : {}) })
	const world = context.world
	const columns = new Map<string, ColumnEntry>()
	// 受測的操作（D464 (1)、D490 (1)）：`when` 的 ref 指到兩個以上的操作是 B 級。
	const tested = operationUnderTest(data, id => world.operation(id))
	if (tested.operations.length >= 2) add('error', 'example.operation_multiple', '/when', `The when steps name ${tested.operations.length} operations (${tested.operations.map(id => operationName(world, id)).join(', ')}); a Scenario with examples tests at most one operation, so name one and describe the others as the situation before it (11 §2, D464, D490).`)
	const returned = returnedOnlyAfter(world, tested.id)
	const picked = operationChoices(tested.id === undefined ? [] : world.operation(tested.id)?.outcomes ?? [])
	// 測建立操作的例子表又寫了那份 Lifecycle 的狀態欄或 `eventPath`（D493 (3)）：建立之前主體還不存在，B 級。
	const created = new Set(tested.id === undefined ? [] : (world.operation(tested.id)?.outcomes ?? []).flatMap(outcome => outcome.creates === undefined ? [] : [outcome.creates]))
	if (created.size > 0) {
		const why = (lifecycleId: string) => `the operation under test ${operationName(world, tested.id!)} has an outcome that creates a new subject of the Lifecycle ${lifecycleId}, which does not exist before the operation; after it, the Lifecycle starts at its initial state and takes the events the outcome triggers (11 §2, D493)`
		for (const [index, column] of examples.inputs.entries()) {
			const lifecycleId = (column.source as Readonly<{ lifecycleId?: unknown }>).lifecycleId
			if (typeof lifecycleId === 'string' && created.has(lifecycleId)) add('error', 'example.created_lifecycle_state', `/examples/inputs/${index}/source`, `This state column gives the state of the Lifecycle ${lifecycleId} before the operation, but ${why(lifecycleId)}. Remove the column.`, lifecycleId)
		}
		const path = eventPathOf(data)
		if (path && created.has(path.lifecycleId)) add('error', 'example.created_lifecycle_state', '/eventPath', `The eventPath walks the Lifecycle ${path.lifecycleId} before the operation, but ${why(path.lifecycleId)}. Remove the eventPath.`, path.lifecycleId)
	}
	for (const field of ['inputs', 'expects'] as const) {
		for (const [index, column] of examples[field].entries()) {
			const path = `/examples/${field}/${index}/source`
			const info = exampleColumnInfo(column.source as StoredInputSource | StoredExpectSource, world, context.lifecycles, tested.id)
			if ((info.kind === 'outcome' || info.kind === 'after') && tested.id === undefined && tested.operations.length < 2)
				add('error', 'example.operation_missing', path, `The column ${info.display} reads the operation under test, but no {{ref}} in the when steps names an operation; write the operation in a when step as {{ref:<operation key>}} (11 §2, D464, D490).`)
			// 受測的操作會回傳的名詞（`returns`）操作前沒有值，不能當輸入。
			if (field === 'inputs' && info.kind === 'noun' && returned.has(info.target))
				add('error', 'example.column_kind', path, `The input column reads the noun ${info.display}, which the operation under test ${operationName(world, tested.id!)} returns: a returned value exists only after the outcome, so it is not an input. Expect it with { after: "${info.display}" } instead, and give the inputs it is computed from (11 §2).`, info.target)
			const usable = (info.kind !== 'outcome' && info.kind !== 'after') || tested.id !== undefined ? resolveColumn(column as StoredExampleColumn, info, field, path, context, add) : false
			columns.set(column.id, { column, info, field, path, usable })
		}
	}
	// 值的型別、範圍、範例資料和狀態（validate 的 error）。
	for (const [rowIndex, row] of examples.rows.entries()) {
		const lists: IntegrityList[] = []
		for (const [columnId, value] of Object.entries(row.values)) {
			const entry = columns.get(columnId)
			if (!entry?.usable) continue
			const at = `/examples/rows/${rowIndex}/values/${jsonPointer('', columnId).slice(1)}`
			// 系統自己挑的名詞（D524 (7)）：結果用不到它的列寫 `null`，用得到卻寫 `null` 由一致性檢查報不符。
			if (value === null && entry.info.kind === 'noun' && picked.has(entry.info.target)) continue
			const before = findings.length
			checkInputValue(value, entry.info, at, context, add)
			if (findings.length === before) {
				const list = integrityList(value, entry.info, at, context)
				if (list) lists.push(list)
			}
		}
		// 參照完整性（D467 (2)、D487 (1)）：每個 list 的識別值不重複；ref 對同一列裡目標 list 的值檢查，這一列沒有給目標的值時不檢查。
		for (const problem of listIntegrityProblems(lists)) add('error', 'example.value_invalid', problem.path, problem.message)
		for (const [columnId, value] of Object.entries(row.expect)) {
			const entry = columns.get(columnId)
			const type = entry?.usable ? entry.info.type : undefined
			// after 欄（D464）：照名詞的型別檢查（list 也檢查），不檢查範圍（預期值只檢查型別）。
			if (type && entry!.info.kind === 'after') {
				// 回傳的名詞寫 `null`：沒回傳它的列不填這一欄就好（`expect` 可以只寫一部分）。
				if (value === null && returned.has(entry!.info.target) && notGivenProblem(type)) {
					add('error', 'example.value_invalid', `/examples/rows/${rowIndex}/expect/${jsonPointer('', columnId).slice(1)}`, `${notGivenProblem(type)}; when the outcome of this row does not return it, leave ${entry!.info.display} out of the row's expect (11 §2, D110).`)
					continue
				}
				checkInputValue(value, entry!.info, `/examples/rows/${rowIndex}/expect/${jsonPointer('', columnId).slice(1)}`, context, add, true)
				continue
			}
			if (!type) continue
			// `record`（D498 (3)）和清單公式的結果逐欄位檢查，和輸入的 list 一筆相同，不檢查範圍。
			if (type.type === 'record' || type.type === 'list') {
				checkInputValue(value, entry!.info, `/examples/rows/${rowIndex}/expect/${jsonPointer('', columnId).slice(1)}`, context, add, true)
				continue
			}
			const problem = value === null ? notGivenProblem(type) : typedValueProblem(value, type, entry!.info, false)
			if (problem) add('error', 'example.value_invalid', `/examples/rows/${rowIndex}/expect/${jsonPointer('', columnId).slice(1)}`, `${problem}; the expected column ${entry!.info.display} has that type (11 §2, D110).`)
		}
	}
	// 有 error（Scenario 已刪除時降成 warning 的也算）或有欄不能用時不做一致性檢查。
	const usable = !scenarioDeleted && !findings.some(finding => finding.level === 'error') && [...columns.values()].every(entry => entry.usable)
	return { findings, columns, usable }
}

/** 一個 Scenario 的例子表的 validate 和一致性檢查（見檔頭）。`scenarioDeleted` 是 Scenario 本身已軟刪除。 */
export async function checkExamples(data: JsonObject, scenarioDeleted: boolean, context: ExamplesContext): Promise<readonly ExamplesFinding[]> {
	return (await analyzeExamples(data, scenarioDeleted, context)).findings
}

/** {@link checkExamples} 的完整結果：診斷、每一列的結果、invariant 錨點的結果和（要求時）每一列算到的東西。validate 和覆蓋用同一份判斷。 */
export async function analyzeExamples(data: JsonObject, scenarioDeleted: boolean, context: ExamplesContext): Promise<ExamplesAnalysis> {
	const examples = examplesOf(data)
	if (!examples) return { findings: [], usable: false, budgetExhausted: false, reached: new Set(), rows: [], invariants: [], facts: [], targets: [] }
	const prepared = prepareExamples(data, examples, scenarioDeleted, context)
	if (!prepared.usable) return { findings: prepared.findings, usable: false, budgetExhausted: false, reached: new Set(), rows: [], invariants: [], facts: [], targets: [] }
	const checked = await consistency(data, examples, prepared.columns, context)
	return { ...checked, findings: [...prepared.findings, ...checked.findings], usable: true }
}

/** 每一列的求值結果，或沒有結果的原因（Scenario 沒有例子表、已刪除，或例子表有 validate 的 error：validate 報細節）。 */
export type ExampleRowResults =
	| Readonly<{ rows: readonly ExampleRowResult[]; /** 結果用到的 Unicode 資料的版本（D500）。 */ dataVersions?: DataVersions }>
	| Readonly<{ unavailable: 'noExamples' | 'deleted' | 'invalid'; reason: string }>

/**
 * 每一列的求值結果（24 §1「Scenario 附上每一列的求值結果、位置」，讀取和試算用）：和 validate 的一致性檢查同一份判斷（欄的解析、值的檢查和一致性檢查都是
 * 同一份程式）。例子表不合法、有 validate 的 error 或 Scenario 已刪除時沒有結果，回傳原因。
 */
export async function exampleRowResults(data: JsonObject, scenarioDeleted: boolean, context: ExamplesContext): Promise<ExampleRowResults> {
	const examples = examplesOf(data)
	if (!examples) return { unavailable: 'noExamples', reason: 'This Scenario has no examples table.' }
	if (scenarioDeleted) return { unavailable: 'deleted', reason: 'This Scenario is deleted, so its examples are not computed; restore it first.' }
	const prepared = prepareExamples(data, examples, false, context)
	if (!prepared.usable) {
		const codes = [...new Set(prepared.findings.filter(finding => finding.level === 'error').map(finding => finding.code))]
		return { unavailable: 'invalid', reason: `The examples table has validate errors (${codes.join(', ') || 'a column does not resolve'}), so its rows are not computed; validate reports where.` }
	}
	const used: Evaluated = { definitions: new Set(), effects: new Set() }
	const { rows } = await consistency(data, examples, prepared.columns, context, used)
	const dataVersions = dataVersionsOf(context.world, { ids: used.definitions, effects: used.effects })
	return { rows, ...(dataVersions ? { dataVersions } : {}) }
}

/** 欄的兩層解析（見檔頭的表）；回傳這個欄能不能用來求值。 */
function resolveColumn(column: StoredExampleColumn, info: ExampleColumnInfo, field: 'inputs' | 'expects', path: string, context: ExamplesContext, add: (level: 'error' | 'warning', code: string, path: string, message: string, target?: string) => void): boolean {
	const world = context.world
	const target = info.target
	const kindName = (id: string): string | undefined => {
		if (world.noun(id)) return 'noun'
		const definition = world.definition(id)
		if (definition) return definition.kind
		if (world.decisionTable(id)) return 'decision table'
		if (worldOutputs(world).has(id)) return 'decision table output'
		if (context.lifecycles(id)) return 'Lifecycle'
		return context.kindOf?.(id)
	}
	const wrongKind = (expected: string) => {
		const actual = kindName(target)
		if (actual === undefined) add('error', 'example.column_missing', path, `The column reads ${target}, which does not exist (D110).`, target)
		else add('error', 'example.column_kind', path, `The column reads ${target}, which is a ${actual}, not ${expected} (11 §2, D110).`, target)
		return false
	}
	switch (info.kind) {
		case 'noun': {
			const noun = world.noun(target)
			if (!noun) return wrongKind('a noun')
			if (!noun.type) {
				add('error', 'example.column_kind', path, field === 'inputs'
					? `The column reads the noun ${target}, which has no type; an input column reads a noun with a type, because only a typed noun has values to give (11 §2, D110).${droppedTypeNote(world, target)}`
					: `The expected column reads the noun ${world.keyOf(target) ?? target}, which has no type; a noun computed by its definedBy has its definition's type (11 §2, D468, D485).${droppedTypeNote(world, target)}`, target)
				return false
			}
			// 由定義算出的名詞（D468）：不是自由的輸入，只能當預期欄（實際值照定義算）；預期欄的名詞要照定義算得出來。訊息寫名詞的 key。
			const shown = world.keyOf(target) ?? target
			if (field === 'inputs' && definedByOf(noun.data)) {
				add('error', 'example.column_kind', path, `The input column reads the noun ${shown}, which is computed by its definedBy, so it is not an input. Make it an expected column ({ noun }) to compare a value with what it computes, and give the inputs its definition reads instead (11 §2, D468).`, target)
				return false
			}
			if (field === 'expects' && !definedByOf(noun.data)) {
				add('error', 'example.column_kind', path, `The expected column reads the noun ${shown}, which has no definedBy; an expected column reads a formula, a predicate, a decision table output or a noun computed by its definedBy (11 §2, D468).`, target)
				return false
			}
			if (field === 'expects' && !definitionGraph(world).computed(target)) {
				const resolved = definitionGraph(world).resolution(target)
				const why = resolved?.status === 'untyped'
					? `its definedBy names the ${resolved.kind === 'output' ? 'decision table output' : resolved.kind} ${world.keyOf(resolved.target) ?? resolved.target}, whose type does not resolve (the diagnostics of that definition say why)`
					: resolved?.status === 'ok'
						? 'its definedBy is on a dependency cycle (semantic.dependency_cycle on the noun)'
						: `its definedBy does not resolve to a formula, predicate or decision table output of the same type (${resolved ? `noun.defined_by_${resolved.status}` : 'noun.defined_by_missing'} on the noun)`
				add('error', 'example.column_kind', path, `The expected column reads the noun ${shown}, which cannot be computed: ${why} (D468, D485).`, target)
				return false
			}
			if (noun.deleted) add('warning', 'example.column_deleted', path, `The column reads the noun ${target}, which is deleted (D110).`, target)
			return true
		}
		case 'formula':
		case 'predicate': {
			const definition = world.definition(target)
			if (!definition || definition.kind !== info.kind) return wrongKind(`a ${info.kind}`)
			if (!info.type) return false
			if (definition.deleted) add('warning', 'example.column_deleted', path, `The column reads the ${info.kind} ${target} of the Rule ${definition.rule}, which is deleted (D110).`, target)
			return true
		}
		case 'output': {
			if (!info.output) return wrongKind('a decision table output')
			if (!info.type) return false
			if (info.output.table.deleted) add('warning', 'example.column_deleted', path, `The column reads the output ${target} of the decision table of the Rule ${info.output.table.rule}, which is deleted (D110).`, target)
			return true
		}
		case 'outcome': {
			// 結果欄（D464）：讀受測的操作；操作不存在、種類不對由 `when` 的引用報（D110）。
			const operation = world.operation(target)
			if (!operation || !info.type) return false
			if (operation.deleted) add('warning', 'example.column_deleted', path, `The outcome column reads the operation ${operationName(world, target)}, which is deleted (D110).`, target)
			return true
		}
		case 'after': {
			// after 欄（D464）：操作後的名詞的值；有 `definedBy` 的名詞用操作後的值重算（D468），所以要算得出來。
			const noun = world.noun(target)
			if (!noun) return wrongKind('a noun')
			const shown = world.keyOf(target) ?? target
			if (!noun.type) {
				add('error', 'example.column_kind', path, `The after column reads the noun ${shown}, which has no type; an after column gives the value of a typed noun after the operation (11 §2, D464).${droppedTypeNote(world, target)}`, target)
				return false
			}
			if (definedByOf(noun.data) && !definitionGraph(world).computed(target)) {
				add('error', 'example.column_kind', path, `The after column reads the noun ${shown}, whose definedBy cannot be computed (the diagnostics on the noun say why) (D464, D468).`, target)
				return false
			}
			if (noun.deleted) add('warning', 'example.column_deleted', path, `The column reads the noun ${target}, which is deleted (D110).`, target)
			return true
		}
		case 'lifecycle': {
			const lifecycle = context.lifecycles(target)
			if (!lifecycle) {
				add('error', 'example.lifecycle_missing', path, `The state column reads the Lifecycle ${target}, which does not exist (D110).`, target)
				return false
			}
			if (lifecycle.deleted) add('warning', 'example.lifecycle_deleted', path, `The state column reads the Lifecycle ${target}, which is deleted (D110).`, target)
			if (!lifecycle.model) return false
			const machine = lifecycle.model.memberMachine(info.member)
			if (!machine.ok) {
				add(lifecycle.deleted ? 'warning' : 'error', 'example.member_missing', path, `The state column's member path does not resolve in the Lifecycle ${target}: ${machine.reason} (D110).`, target)
				return false
			}
			return true
		}
	}
}

/**
 * 參照完整性要看的一格（{@link listIntegrityProblems}）：讀 list 名詞、裡面有清單的 `record` 名詞（D508）、有裝識別值的集合的名詞（補格式組 2d）的輸入欄，直接寫的值或 `{ fixture }`（範例資料的名詞要是這個欄的名詞），值換成
 * JSON Schema 的寫法。範例資料的問題報在那一格（`{ fixture }`），訊息寫第幾筆。
 */
function integrityList(value: unknown, info: ExampleColumnInfo, at: string, context: ExamplesContext): IntegrityList | undefined {
	const type = info.type
	if (info.kind !== 'noun' || !type || type.type === 'states' || (type.type !== 'list' && !(type.type === 'record' && holdsInnerList(type)) && !holdsRefSet(type))) return undefined
	const world = context.world
	const base = { id: info.target, key: info.display, type }
	const where = (steps: readonly IntegrityStep[]) => steps.reduce<string>((path, step) => jsonPointer(path, typeof step === 'number' ? step : step.id), at)
	if (isRecord(value) && typeof value.fixture === 'string') {
		const fixture = context.fixture(value.fixture)
		if (!fixture || fixture.noun !== info.target) return undefined
		return { ...base, value: fixture.value, at: () => jsonPointer(at, 'fixture'), checkedAlone: true }
	}
	return { ...base, value: storedToSchemaValue(value, type, world.universe, world.lists), at: where }
}

/** 一個輸入值的型別、範圍、範例資料和狀態。 */
function checkInputValue(value: unknown, info: ExampleColumnInfo, path: string, context: ExamplesContext, add: (level: 'error' | 'warning', code: string, path: string, message: string, target?: string) => void, expected = false): void {
	const type = info.type
	if (!type) return
	if (type.type === 'states') {
		if (typeof value === 'string' && !type.states.includes(value)) add(context.lifecycles(info.target)?.deleted ? 'warning' : 'error', 'example.state_missing', path, `${info.model?.keyOf(value) ?? value} is not a state of the FSM that the state column ${info.display} reads (D110).`, value)
		return
	}
	if (isRecord(value) && typeof value.fixture === 'string') {
		const fixture = context.fixture(value.fixture)
		if (fixture && fixture.noun !== info.target) add('error', 'example.fixture_type', `${path}/fixture`, `The example data ${value.fixture} ${fixture.noun === undefined ? 'has no noun' : `is typed by the noun ${fixture.noun}`}, not by the column's noun ${info.display} (${info.target}); a row uses example data of the column's noun (D333, 19 §4).`, value.fixture)
		return
	}
	// 預期欄可以是公式；`owner` 是欄位屬於誰。
	const ofNoun = info.kind !== 'formula'
	const describe = ofNoun ? `the column ${info.display} reads the noun ${info.target}` : `the column ${info.display} expects the value of the formula ${info.target}`
	const owned = ofNoun ? `the noun ${info.display}` : `the formula ${info.display}`
	// 沒給（D498 (1)）。
	if (value === null) {
		const problem = notGivenProblem(type)
		if (problem) add('error', 'example.value_invalid', path, `${problem}; ${describe} (11 §2, D110).`)
		return
	}
	if (type.type === 'list') {
		if (!Array.isArray(value)) {
			add('error', 'example.value_invalid', path, `The ${ofNoun ? 'noun' : 'value'} is a list: write a list of items keyed by field; ${describe} (11 §2, D110).`)
			return
		}
			if (!expected && type.maxItems !== undefined && value.length > type.maxItems) add('error', 'example.input_out_of_range', path, `The list has ${value.length} items, more than the noun's maxItems ${type.maxItems}; ${describe} (D314, D318).`)
		for (const [index, item] of value.entries()) {
			const itemAt = jsonPointer(path, index)
			if (!isRecord(item)) {
				add('error', 'example.value_invalid', itemAt, `A list item is an object keyed by field; ${describe} (11 §2, D110).`)
				continue
			}
			fields(item, type.fields, itemAt, '', 'item')
		}
		return
	}
	entered(value, type, path, describe, '')

	/** 一筆（list 的一筆、`record`）的欄位；`within` 是前面經過的欄位的 `key`（`body.`）。 */
	function fields(item: Readonly<Record<string, unknown>>, declared: readonly StoredField[], at: string, within: string, owner: 'item' | 'record') {
		for (const field of Object.keys(item)) if (!declared.some(candidate => candidate.id === field)) add('error', 'example.value_invalid', jsonPointer(at, field), `${field} is not a field of ${within === '' ? '' : `${within.slice(0, -1)} in `}${owned} (D358, D110).`)
		for (const field of declared) {
			if (!Object.hasOwn(item, field.id)) {
				// 可以不給的欄位（D498 (1)）。
				if (field.type.optional) continue
				const condition = onlyIfOf(field.type, declared)
				if (condition) {
					// 條件成立才必填（D509）；看的欄位沒有值時不成立。
					if (condition.values.some(value => value.id === item[condition.field.id])) add('error', 'example.value_invalid', at, `The ${owner} has no value for the field ${within}${field.key}, which is given when ${onlyIfText(condition)} (D509, D110).`)
					continue
				}
				add('error', 'example.value_invalid', at, `The ${owner} has no value for the field ${within}${field.key}; every ${owner} gives every field that is not optional (D358, D110).`)
				continue
			}
			const condition = onlyIfOf(field.type, declared)
			if (condition && !condition.values.some(value => value.id === item[condition.field.id])) {
				// 看的欄位的值本身寫錯時，那一個另外報，這裡不說它該不該有。
				const governor = item[condition.field.id]
				if (governor === undefined || (condition.field.type as StoredEnumType).values.some(value => value.id === governor)) {
					add('error', 'example.value_invalid', jsonPointer(at, field.id), `The field ${within}${field.key} is given only when ${onlyIfText(condition)}${governor === undefined ? `, and this ${owner} has no ${condition.field.key}` : ''}: leave it out (D509, D110).`)
					continue
				}
			}
			// ref（D467）的值照對方識別欄位的型別檢查；指到哪一筆在這一列的所有值都檢查完之後看（{@link integrityList}）。
			const fieldType = fieldValueType(field.type, info.lists)
			if (fieldType) entered(item[field.id], fieldType, jsonPointer(at, field.id), `the field ${within}${field.key} of ${owned}`, `${within}${field.key}.`)
		}
	}

	function entered(entry: unknown, valueType: StoredNounType, at: string, what: string, within: string) {
		if (valueType.type === 'list') {
			if (!Array.isArray(entry)) return add('error', 'example.value_invalid', at, `The value is a list: write a list of items keyed by field ([] is an empty list); ${what} (11 §2, D110, D508).`)
			if (!expected && valueType.maxItems !== undefined && entry.length > valueType.maxItems) add('error', 'example.input_out_of_range', at, `The list has ${entry.length} items, more than its maxItems ${valueType.maxItems}; ${what} (D314, D318, D508).`)
			for (const [index, item] of entry.entries()) {
				if (isRecord(item)) fields(item, valueType.fields, jsonPointer(at, index), within, 'item')
				else add('error', 'example.value_invalid', jsonPointer(at, index), `A list item is an object keyed by field; ${what} (11 §2, D110).`)
			}
			return
		}
		if (valueType.type !== 'record') return scalar(entry, valueType, at, what)
		if (!isRecord(entry)) {
			add('error', 'example.value_invalid', at, `The value is a record: write an object keyed by field; ${what} (11 §2, D110).`)
			return
		}
		fields(entry, valueType.fields, at, within, 'record')
	}

	function scalar(entry: unknown, scalarType: StoredScalarType, at: string, what: string) {
		const problem = typedValueProblem(entry, scalarType, info, false)
		if (problem) {
			add('error', 'example.value_invalid', at, `${problem}; ${what} (11 §2, D110).`)
			return
		}
		// 預期值（after 欄）只檢查型別（見檔頭）。
		if (expected) return
		const range = typedValueProblem(entry, scalarType, info, true)
		if (range) add('error', 'example.input_out_of_range', at, `${range}: the input is outside the range the noun declares, so the example is written wrong; ${what} (D314, D318).`)
	}
}

/** 沒給（`null`，D498 (1)）但這個欄的型別一定有值的原因；可以不給時是 undefined。 */
function notGivenProblem(type: ExampleValueType): string | undefined {
	return 'optional' in type && type.optional ? undefined : `null means the value is not given, but this ${type.type} always has one: write a value${type.type === 'list' ? ' ([] is an empty list)' : '; make the type optional only if the requirement says the value may be missing'} (D498)`
}

/**
 * 一個值不合欄的型別的原因（{@link valueProblem}；duration、instant、text、set 用 `bedrock/expression` 的輸入檢查，D465–D467）。`range` 時也檢查
 * 宣告的範圍和長度。合型別時是 undefined。
 */
function typedValueProblem(value: unknown, type: ValueType | StoredScalarType, info: ExampleColumnInfo, range: boolean): string | undefined {
	if (!isRichType(type)) return valueProblem(value, type, range)
	const problem = richValueProblem(value, type, info.universe ?? (() => undefined), info.lists)
	if (!problem || (problem.range && !range)) return undefined
	return problem.message
}

// ---- 一致性檢查 ----

type ColumnEntry = Readonly<{ column: StoredExampleColumn; info: ExampleColumnInfo; field: 'inputs' | 'expects'; path: string; usable: boolean }>

/**
 * 一張決策表對一列的結果。`deciding` 是決定結果的規則（元素 ID）；`targets` 是這次 match 經過的主張目標（決定結果的分支、表的公式和 Predicate 欄的計算）和沒有做完時
 * 可能經過的東西（D455 第 (1) 點；只在收集時有）。
 */
type TableOutcome = (
	| Readonly<{ status: 'decided'; deciding: readonly string[]; outputs: ReadonlyMap<string, StoredValue>; raw?: Readonly<{ inputs: Readonly<Record<string, unknown>>; outputs: Readonly<Record<string, unknown>> }> }>
	| Readonly<{ status: 'gap' }>
	| Readonly<{ status: 'contradiction'; deciding: readonly string[] }>
	| Readonly<{ status: 'infeasible'; combinations: readonly string[] }>
	| Readonly<{ status: 'missing'; reason: string; inputs: readonly string[] }>
	| Readonly<{ status: 'failed'; reason: string; incomplete?: true; unverifiable?: true; outOfRange?: Readonly<{ definition: string; message: string }> }>
) & Readonly<{ targets?: TableTargets }>

/** 一次 match 經過的主張目標（{@link TableOutcome}）：`direct` 是決定結果的分支，`upstream` 是表的公式、Predicate 欄的計算經過的目標。 */
type TableTargets = Readonly<{ direct: readonly string[]; upstream: readonly string[]; attempted: readonly string[] }>

/**
 * 一個定義在一列實際經過的東西（D455 第 (1) 點）：`definitions` 是讀到值的定義（自己和 `bedrock/expression` 的 `reads` 從它走得到的），`thresholds` 是其中
 * 算到的比較（門檻的 key → 所在的定義），`inputs` 是其中讀到的名詞和決策表的輸出；求值中途失敗、超過上限時，`attempted` 是它的閉包（還沒算到的定義和門檻算求不出值）。
 */
type DefinitionTrace = Readonly<{ definitions: ReadonlySet<string>; thresholds: ReadonlyMap<string, string>; inputs: readonly ReadTarget[]; attempted: readonly string[] }>

const NO_DEFINITIONS: ReadonlySet<string> = new Set()

/** 一次求值的 {@link DefinitionTrace}：從 `id` 沿著 `reads` 走到的定義、它們裡面算到的比較；求值沒有成功或 `id` 的值求不出時，另外帶閉包。 */
function traceFrom(id: string, outcome: EvaluationOutcome, closure: () => readonly string[]): DefinitionTrace {
	if (!outcome.ok) return { definitions: NO_DEFINITIONS, thresholds: new Map(), inputs: [], attempted: closure() }
	// 同一組輸入的求值結果是同一個物件（`prepareEvaluation` 記下的），經過的定義也相同：每個結果算一次。
	let byId = traceMemo.get(outcome)
	if (!byId) traceMemo.set(outcome, byId = new Map())
	let found = byId.get(id)
	if (!found) byId.set(id, found = traceOf(id, outcome, closure))
	return found
}

const traceMemo = new WeakMap<EvaluationOutcome, Map<string, DefinitionTrace>>()

function traceOf(id: string, outcome: Extract<EvaluationOutcome, { ok: true }>, closure: () => readonly string[]): DefinitionTrace {
	const edges = new Map<string, ReadTarget[]>()
	for (const { from, to } of outcome.reads ?? []) {
		const known = edges.get(from)
		if (known) known.push(to)
		else edges.set(from, [to])
	}
	const definitions = new Set<string>([id])
	const inputs = new Map<string, ReadTarget>()
	const queue = [id]
	while (queue.length > 0) {
		for (const next of edges.get(queue.pop()!) ?? []) {
			if (next.kind !== 'definition') inputs.set(next.id, next)
			else if (!definitions.has(next.id)) {
				definitions.add(next.id)
				queue.push(next.id)
			}
		}
	}
	const thresholds = new Map<string, string>()
	for (const record of outcome.comparisons ?? []) if (definitions.has(record.definition)) thresholds.set(exampleTargetKey.threshold(record.definition, record.path), record.definition)
	return { definitions, thresholds, inputs: [...inputs.values()], attempted: outcome.results.get(id)?.status === 'failed' ? closure() : [] }
}

/** {@link effectReads} 問的是另外給的條件（兩筆 `effect` 的比對），不是某個名詞的值。 */
const HOLDS = Symbol('holds')
/** 套用一筆 `effect` 時，算 `noun` 的值讀到的定義、決策表的輸出，和算到的比較。 */
function effectReads(applied: EffectApplication, noun: string | typeof HOLDS): Readonly<{ definitions: readonly string[]; nouns: readonly string[]; outputs: readonly ReadTarget[]; comparisons: EffectTrace['comparisons'] }> {
	if (applied.status === 'missing' || !applied.trace) return { definitions: [], nouns: [], outputs: [], comparisons: [] }
	const read = (noun === HOLDS ? applied.trace.holds : applied.trace.reads.get(noun)) ?? []
	const definitions = new Set(read.filter(item => item.kind === 'definition').map(item => item.id))
	return { definitions: [...definitions], nouns: read.filter(item => item.kind === 'noun').map(item => item.id), outputs: read.filter(item => item.kind === 'output'), comparisons: applied.trace.comparisons.filter(item => definitions.has(item.definition)) }
}

/** 套用成功的 `effect` 讀到的（{@link effectReads}），寫成主張目標的 key。 */
function effectReadKeys(applied: EffectApplication, noun: string | typeof HOLDS): readonly string[] {
	if (applied.status !== 'applied') return []
	const { definitions, comparisons } = effectReads(applied, noun)
	return [...definitions.map(exampleTargetKey.definition), ...comparisons.map(item => exampleTargetKey.threshold(item.definition, item.path))]
}

/** 讀取和試算的狀態換成主張目標的結果（沿用既有的比對：只有 `mismatch` 是不符，D455 第 (1) 點）。 */
function checkResultOf(status: ExampleResultStatus): ExampleCheckResult {
	return status === 'consistent' ? 'passed' : status === 'mismatch' ? 'mismatch' : 'not_evaluable'
}

/** 一個定義對一列的求值：值、缺的名詞，或求不出的原因（`incomplete` 是超過上限或預算，D276 的檢查沒有完成）。 */
/** `unverifiable`：讀到「已表達、模型不可驗」的操作後的值；`outOfRange`：讀到 `effect` 超出範圍的操作後的值；`conflict`：讀到兩筆 `effect` 算得不同的操作後的值（D464）。 */
type DefinitionResult = Readonly<{ value?: EvaluationValue; missing?: readonly string[]; failed?: string; incomplete?: true; unverifiable?: true; outOfRange?: true; conflict?: true }>

/**
 * 一列的一個結果的狀態（讀取和試算用，和診斷同一份判斷）。`unverifiable` 是「已表達、模型不可驗」（D455 (3)、D464 (1)）；`conflict` 是同一個結果的兩筆 `effect`
 * 算得不同（`example.effect_conflict`，和 `effect_out_of_range` 的 `outOfRange` 一樣是已知矛盾的狀態）。`notCompared` 是結果欄填了由環境決定的結果，照它算 after，
 * 結果欄本身不比（D578 (3)）。
 */
export type ExampleResultStatus = 'consistent' | 'mismatch' | 'infeasible' | 'outOfRange' | 'conflict' | 'notEvaluable' | 'gap' | 'incomplete' | 'unverifiable' | 'notCompared'

/**
 * 一列的求值結果（24 §1「Scenario 附上每一列的求值結果、位置」，讀取和試算用）：每個預期欄的預期值、算出的值和狀態；路徑上每個有 guard 的條件事件
 * 決策有沒有產生它；位置是 `eventPath` 走到的狀態（顯示用的路徑字串）或狀態欄的狀態。值照存放的寫法（enum 寫傳輸值）。
 */
export type ExampleRowResult = Readonly<{
	row: string
	title?: string
	source: ExampleRowSource
	position: Readonly<{ reached?: readonly string[]; states?: Readonly<Record<string, string>> }>
	expects: readonly Readonly<{ column: string; display: string; expected: ExampleCellValue; actual?: ExampleCellValue; status: ExampleResultStatus; code?: string }>[]
	guards: readonly Readonly<{ step: number; event: string; table: string; produced?: boolean; status: ExampleResultStatus; code?: string }>[]
	/**
	 * 這一列給齊了全部輸入的決策表（D380）：有沒有落在宣告的不可能的組合裡。`infeasible` 和 validate 的 `example.infeasible` 是同一份判斷（同一張表在預期欄、
	 * guard 或這裡只報一次）；`consistent` 是路徑經過的每個快照都不在不可能的組合裡；求不出時是 `notEvaluable` 或 `incomplete`（這一輪本身不出診斷）。
	 */
	tables: readonly Readonly<{ table: string; status: ExampleResultStatus; code?: string }>[]
}>

const stateKey = (lifecycleId: string, member: readonly string[] | undefined) => `${lifecycleId}\u0000${member?.join('.') ?? ''}`

/**
 * 一次求值或一次 match 用掉的預算（一次 validate 共用的總預算，設計第三版 §3.11）。單位是「一次公式或 Predicate 的求值，或一次決策表的 match」，不是 bedrock
 * 內部的工作量：一次求值本身另外受 bedrock 的上限保護（`maxWork` 等，超過時是檢查沒有完成）。單位和總量都是實作細節（11 §7.4）。
 */
const EVALUATION_COST = 1

/** 例子表裡的值的顯示（after 欄，JSON Schema 的寫法）。 */
function shownValue(value: unknown): string {
	if (value === null) return NOT_GIVEN
	return typeof value === 'string' || typeof value === 'boolean' ? String(value) : JSON.stringify(value)
}

/** 同一份索引（`world`）共用的編譯（{@link consistency}），validate 和收集事實的分開。只有編譯，沒有求值結果（{@link EvaluationMemo}）。 */
const preparedByWorld = new WeakMap<ExpressionWorld, Readonly<{ plain: Map<string, PreparedEvaluation>; collecting: Map<string, PreparedEvaluation> }>>()

function sharedPrepared(world: ExpressionWorld, collect: boolean): Map<string, PreparedEvaluation> {
	let found = preparedByWorld.get(world)
	if (!found) preparedByWorld.set(world, found = { plain: new Map(), collecting: new Map() })
	return collect ? found.collecting : found.plain
}

/** 診斷碼 → 讀取和試算的狀態。 */
const STATUS_OF: Readonly<Record<string, ExampleResultStatus>> = Object.freeze({
	'example.mismatch': 'mismatch',
	'example.infeasible': 'infeasible',
	'formula.result_out_of_range': 'outOfRange',
	'example.not_evaluable': 'notEvaluable',
	'example.decision_gap': 'gap',
	'example.evaluation_incomplete': 'incomplete',
	'example.model_unverifiable': 'unverifiable',
	'example.effect_out_of_range': 'outOfRange',
	'example.effect_conflict': 'conflict',
})

/** 編譯時超過上限（節點、深度、位數）的診斷碼：檢查沒有完成，不是未完成（11 §7.4，和 Rule 的 `expression.limit` 相同）。 */
const LIMIT_CODES: readonly string[] = Object.freeze(['expression.definition_limit', 'expression.evaluation_limit'])

/** 一張例子表求值時用到的定義和效果（決策表的欄也是照定義算的）。 */
type Evaluated = Readonly<{ definitions: Set<string>; effects: Set<RuleEffect> }>

async function consistency(data: JsonObject, examples: StoredExamples, columns: ReadonlyMap<string, ColumnEntry>, context: ExamplesContext, used?: Evaluated): Promise<Readonly<{ findings: readonly ExamplesFinding[]; rows: readonly ExampleRowResult[]; invariants: readonly InvariantRowOutcome[]; facts: readonly ExampleRowFacts[]; targets: readonly ExampleRowTargets[]; budgetExhausted: boolean; reached: ReadonlySet<string>; selected?: RowsSelecting }>> {
	const world = context.world
	/** 由定義算出的名詞（D468）：預期欄的 `{ noun }` 照它的定義比對，輸入照依賴算（`definition-graph.ts`）。 */
	const graph = definitionGraph(world)
	/** 預期欄實際比對的東西：名詞欄換成它的定義（公式、Predicate 或決策表的輸出）。 */
	const expectTarget = (info: ExampleColumnInfo): Readonly<{ kind: 'formula' | 'predicate' | 'output'; target: string; output?: NonNullable<ExampleColumnInfo['output']> }> => {
		if (info.kind === 'noun') {
			const definition = graph.computed(info.target)!
			if (definition.kind === 'output') return { kind: 'output', target: definition.target, output: worldOutputs(world).get(definition.target)! }
			return { kind: definition.kind, target: definition.target }
		}
		return { kind: info.kind as 'formula' | 'predicate' | 'output', target: info.target, ...(info.output ? { output: info.output } : {}) }
	}
	let budgetExhausted = false
	/** 列實際求值到的定義所在的 Rule（每個定義的閉包算一次）。 */
	const reachedRules = new Set<string>()
	const reachedDefinitions = new Set<string>()
	const reach = (id: string) => {
		if (reachedDefinitions.has(id)) return
		reachedDefinitions.add(id)
		for (const definition of closureOf(world, [id]).definitions) {
			const rule = world.definition(definition)?.rule
			if (rule !== undefined) reachedRules.add(rule)
		}
	}
	const findings: ExamplesFinding[] = []
	const results: ExampleRowResult[] = []
	const invariantOutcomes: InvariantRowOutcome[] = []
	const rowFacts: ExampleRowFacts[] = []
	const collect = context.collectFacts === true
	const selected = new Set<string>()
	/** 每一列命中的主張目標和它的檢查（D455 第 (1) 點，只在收集時）。 */
	const rowTargets: ExampleRowTargets[] = []
	/** 一個定義的閉包裡的定義的目標 key（計算沒有做完時，它可能經過的定義；每個定義算一次）。 */
	const closureKeys = new Map<string, Readonly<{ keys: readonly string[]; outputs: readonly string[] }>>()
	const definitionClosure = (id: string) => {
		let found = closureKeys.get(id)
		if (!found) {
			const closure = closureOf(world, [id])
			closureKeys.set(id, found = { keys: [...closure.definitions].map(exampleTargetKey.definition), outputs: [...closure.outputs] })
		}
		return found
	}
	const definitionKeysOf = (id: string): readonly string[] => definitionClosure(id).keys
	const nounColumns = new Map<string, string>()
	const stateColumns = new Map<string, string>()
	for (const [id, entry] of columns) {
		if (entry.field !== 'inputs') continue
		if (entry.info.kind === 'noun') nounColumns.set(entry.info.target, id)
		else stateColumns.set(stateKey(entry.info.target, entry.info.member), id)
	}
	// 決策表編譯一次（呼叫端可以跨 Scenario 快取）。
	const tables = new Map<string, Promise<DecisionTableCheck>>()
	const compiled = (table: WorldDecisionTable) => {
		let found = tables.get(table.id)
		if (!found) tables.set(table.id, found = context.compiledTable ? context.compiledTable(table.id) : compileTableForExamples(table, world, context.lifecycleDomains))
		return found
	}
	// 公式和 Predicate 各自編譯一次（一個定義的錯誤不影響其他定義）。沒有換掉定義、沒有調小上限時，同一份索引的 Scenario 共用編譯（validate 和覆蓋各一份：
	// 覆蓋多記比較和讀到的定義）；求值結果記在這一次計算的 `context.evaluations`。
	const prepared = context.replace === undefined && context.limits === undefined ? sharedPrepared(world, collect) : new Map<string, PreparedEvaluation>()
	const preparedOf = (id: string) => {
		used?.definitions.add(id)
		let found = prepared.get(id)
		if (!found) prepared.set(id, found = prepareEvaluation(world, [id], { ...(context.limits ? { limits: context.limits } : {}), ...(collect ? { comparisons: true, reads: true } : {}), ...(context.replace ? { replace: context.replace } : {}) }))
		return found
	}
	const budget = context.budget ?? { remaining: Number.POSITIVE_INFINITY }
	const outcomeTargetBudget = context.outcomeTargetBudget ?? { remaining: Number.POSITIVE_INFINITY }

	// 受測的操作（D464 (1)、D490 (1)）：結果怎麼合成、after 怎麼算（見檔頭）。每個 Scenario 算一次。
	const operation = operationUnderTest(data, id => world.operation(id)).id
	const tested = operation === undefined ? undefined : world.operation(operation)
	const outcomes = tested?.outcomes ?? []
	const outcomeOrder = new Map(outcomes.map((outcome, index) => [outcome.id, index]))
	/** 受測的操作回傳的、只在回傳它的結果之後有值的名詞（{@link returnedOnlyAfter}；有 `definedBy` 的照一般由定義算出的名詞算）。 */
	const returned = returnedOnlyAfter(world, operation)
	/** 受測的操作自己挑的名詞（結果的 `choices`）：值寫在輸入欄，算出的結果有挑它時才有。 */
	const picked = operationChoices(outcomes)
	/** 結果挑了、例子表卻沒有欄給值的名詞：每個名詞合併成一筆。 */
	const pickMissing = new Map<string, Set<string>>()
	/** 由外部系統給出的結果（`source: "environment"`）：列填了它就當成外部系統這次回了它（D578 (3)）。`whenUnavailable` 引用的結果照事件可不可用換（D493 (2)）。 */
	const givenElsewhere = new Set(outcomes.filter(outcome => outcome.source === 'environment').map(outcome => outcome.id))
	/**
	 * 預期的結果模型算不出來的原因（「已表達、模型不可驗」）：算出的結果的 `whenExists`（看不出要建立的主體是不是已經有了，模型照還沒有算，17 §8.5）。`computed` 是算出的結果，
	 * 由列填的（`given`，D578 (3)）不算。
	 */
	const undecidable = (expected: unknown, computed: Readonly<{ id?: string; given?: true }>): string | undefined => {
		if (typeof expected !== 'string' || computed.given || expected === computed.id) return undefined
		const creator = outcomes.find(item => item.id === computed.id)
		return creator?.whenExists === expected ? `which ${creator.key} becomes when the subject it creates already exists (whenExists), and a row does not say whether it does` : undefined
	}
	/** 受測的操作的某個結果觸發事件或 `creates` 的 Lifecycle：操作後讀它們的狀態要先求出結果（D493 (1)(3)）。 */
	/** 受測的操作觸發的 Lifecycle 不一定是欄或 `eventPath` 的（讀取時只先讀那些），沒有時從世界讀。 */
	const lifecycleOf = (id: string) => context.lifecycles(id) ?? world.lifecycle(id)
	const touched = new Set(outcomes.flatMap(outcome => [...(outcome.events ?? []).map(event => event.lifecycleId), ...(outcome.creates === undefined ? [] : [outcome.creates])]))
	const anchoredRules = operation === undefined ? [] : operationAnchoredRules(world, operation)
	/** 錨在受測的操作上的 `condition`、`permission` Rule（結果的合成）。 */
	const contributors = anchoredRules.flatMap(entry => {
		const anchors = entry.anchors.filter(anchor => anchor.kind === 'condition' || anchor.kind === 'permission')
		return anchors.length > 0 ? [{ ...entry, anchors }] : []
	})
	/** 每個結果的 `effect`：錨在這個操作、這個結果上的 `effect` 錨點所在 Rule 的 `expression.effects`（D463 (2)）。 */
	const effectsOf = new Map<string, { rule: string; effect: RuleEffect }[]>()
	for (const entry of anchoredRules) {
		const own = new Set(entry.anchors.filter(anchor => anchor.kind === 'effect' && anchor.outcome !== undefined).map(anchor => anchor.outcome!))
		for (const effect of ruleEffects(entry.data.expression)) if (own.has(effect.outcome)) effectsOf.set(effect.outcome, [...effectsOf.get(effect.outcome) ?? [], { rule: entry.rule, effect }])
	}
	/** 錨在受測的操作上的 invariant（給了 {@link ExamplesContext.invariants} 時）。 */
	const operationInvariants: readonly OperationInvariantAnchor[] = operation !== undefined && context.invariants ? context.invariants.onOperation(operation) : []
	// 效果各自編譯一次。
	const preparedEffects = new Map<RuleEffect, PreparedEffect>()
	/** 有 `onlyIf` 關係的欄位分給好幾個 `effect` 改時，合起來的那一筆（D509）。 */
	const jointEffects = new Map<RuleEffect, ReturnType<typeof jointEffect>>()
	const jointOf = (own: RuleEffect) => {
		let found = jointEffects.get(own)
		if (!found) jointEffects.set(own, found = jointEffect(world, own, (effectsOf.get(own.outcome) ?? []).map(item => item.effect)))
		return found
	}
	const effectOf = (effect: RuleEffect) => {
		used?.effects.add(effect)
		let found = preparedEffects.get(effect)
		if (!found) preparedEffects.set(effect, found = prepareEffect(world, effect, context.limits, { record: collect }))
		return found
	}

	/**
	 * 有 `effect` 用 `edit` 或整份換掉改清單的結果（補格式組 3b）：每個名詞的操作後的值從合起來的 `effect` 算（`afterTogether`），不是各自算完再合，因為筆數不同，而且兩份清單各由一個 `effect` 改時，
	 * 單獨看其中一個會以為 ref 指不到。
	 */
	const resizing = new Set([...effectsOf].filter(([, list]) => list.some(item => resizedLists(world, item.effect.set).length > 0)).map(([outcome]) => outcome))
	/** 一個結果的全部 `effect` 對一個名詞的改法；合不起來（B 級，`effect-values.ts`）時是原因。 */
	const mergedEntry = (outcome: string, noun: string): Readonly<{ entry: unknown }> | Readonly<{ reason: string }> => {
		const entries = (effectsOf.get(outcome) ?? []).flatMap(item => Object.hasOwn(item.effect.set, noun) ? [item.effect.set[noun]] : [])
		const type = world.noun(noun)?.type
		if (type?.type !== 'list') return { entry: entries[0] }
		const entry = mergedListEntry(type, entries)
		const clash = entry === undefined ? listClash(type, entries) : undefined
		return entry === undefined ? { reason: clash ? CLASH_REASONS[clash] : 'one of the effects is not valid for this list; validate reports it' } : { entry }
	}
	/** 沒有任何 `effect` 的 `set`，只拿來算（`afterTogether`）；每個 Scenario 一種只編譯一次。 */
	const madeEffects = new Map<string, PreparedEffect>()
	const madeEffect = (key: string, outcome: string, set: Readonly<Record<string, unknown>>, extra?: Parameters<typeof prepareEffect>[3]): PreparedEffect => {
		let found = madeEffects.get(key)
		if (!found) madeEffects.set(key, found = prepareEffect(world, { index: -1, path: '/expression/effects/-1', outcome, set }, context.limits, { ...extra, record: collect }))
		return found
	}
	/** 這個結果改的、和這個名詞之間有 ref（一路連過去的都算）的名詞：操作後的值要一起看 ref 指不指得到。`unknown` 是列了卻沒有 `effect`、或合不起來的，操作後是什麼不知道。 */
	const connected = (outcome: string, noun: string): Readonly<{ known: readonly string[]; unknown: readonly string[] }> => {
		const record = outcomes.find(item => item.id === outcome)!
		const changed = [...new Set([...record.changes, ...record.returns ?? []])].filter(id => graph.computed(id) === undefined)
		const known = [noun]
		const unknown: string[] = []
		for (const from of known) {
			for (const id of changed) {
				if (known.includes(id) || unknown.includes(id) || !refConnected(world, from, id)) continue
				const usable = (effectsOf.get(outcome) ?? []).some(item => Object.hasOwn(item.effect.set, id)) && 'entry' in mergedEntry(outcome, id)
				;(usable ? known : unknown).push(id)
			}
		}
		return { known, unknown }
	}

	// `eventPath`：重放的快照（路徑走完、每個有 guard 的條件事件發生之前）。
	const eventPath = eventPathOf(data)
	const pathModel = eventPath ? context.lifecycles(eventPath.lifecycleId)?.model : undefined
	const snapshots = new Map<number, readonly LifecycleStateRef[] | undefined>()
	const snapshotAt = (count: number): readonly LifecycleStateRef[] | undefined => {
		if (!eventPath || !pathModel) return undefined
		if (!snapshots.has(count)) {
			const replay = replaySnapshot(pathModel, eventPath.events.slice(0, count))
			snapshots.set(count, replay.status === 'walked' ? replay.states : undefined)
		}
		return snapshots.get(count)
	}
	const guardSteps = eventPath && pathModel ? guardsOnPath(eventPath.lifecycleId, eventPath.events, world) : []
	/** 路徑上由操作觸發的事件（D463 (4)）和推出的 guard：每一列照它判斷那一步會不會觸發（見檔頭）。 */
	const pathTriggers = eventPath && pathModel ? lifecycleTriggers(world, eventPath.lifecycleId) : undefined
	const operationSteps = eventPath && pathTriggers ? eventPath.events.flatMap((event, index) => pathTriggers.has(event) ? [{ index, event, operations: [...new Set(pathTriggers.get(event)!.map(item => operationName(world, item.operation)))].sort() }] : []) : []
	const pathDerived = operationSteps.length > 0 ? await derivedGuards(world, eventPath!.lifecycleId, context.lifecycleDomains) : undefined
	/** 推出的 guard 缺輸入（D381）：每個事件（路徑的那一步）合併成一筆。 */
	const derivedMissing = new Map<number, { event: string; operations: readonly string[]; inputs: Set<string>; rows: Set<string> }>()
	const finalCount = eventPath ? eventPath.events.length : 0
	/**
	 * 受測的操作之後（D464 (1)）：名詞是 after 的值；受測的操作觸發的 Lifecycle 讀操作後的快照（D493 (1)(3)，`afterState`），其他 Lifecycle 的快照和路徑走完時相同。由定義算出的名詞、讀它們的表用這一刻重算（D468）。
	 */
	const AFTER = finalCount + 1
	const reached = eventPath && pathModel ? snapshotAt(finalCount)?.map(state => pathModel.displayState(state)) : undefined
	/** 路徑上的 guard 缺輸入（D381）：每個 guard 事件（路徑的那一步）合併成一筆，記下 guard 所在的表、缺的輸入和列（都去重）。 */
	const guardMissing = new Map<number, { event: string; tables: Set<string>; inputs: Set<string>; rows: Set<string> }>()
	/** 這一列給齊了全部輸入的決策表（D380），一個 Scenario 算一次（每一列都給每個輸入欄，11 §2）；Impact 用同一份（`expression-impact.ts`）。 */
	const candidates = exampleInputTables(examples, world, eventPath, operation)
	/** invariant 錨點的範圍（W-03g1，見檔頭）：每一列要求哪些錨點的 Predicate、依什麼進來。 */
	const invariantScope = scopeOfInvariants(data, eventPath, pathModel, [...stateColumns.values()].map((columnId) => {
		const info = columns.get(columnId)!.info
		return { columnId, lifecycleId: info.target, ...(info.member ? { member: info.member } : {}) }
	}), context.invariants)

	/** 一筆 `effect` 可能讀到的定義（主張目標的 key）：計算沒有做完、不知道讀到哪裡時用。 */
	const effectClosures = new Map<RuleEffect, Readonly<{ keys: readonly string[]; outputs: readonly string[] }>>()
	const effectClosure = (effect: RuleEffect) => {
		let found = effectClosures.get(effect)
		if (!found) {
			const closure = closureOf(world, [], [...effectReferences(effect)])
			effectClosures.set(effect, found = { keys: [...closure.definitions].map(exampleTargetKey.definition), outputs: [...closure.outputs] })
		}
		return found
	}
	const effectClosureKeys = (effect: RuleEffect): readonly string[] => effectClosure(effect).keys
	const effectOutputs = (effect: RuleEffect): readonly string[] => effectClosure(effect).outputs
	/** 限制系統挑什麼值的 Predicate（錨點 `choice`，D524），每個結果的都算。 */
	const choicePredicates = (): readonly string[] => picked.size === 0 || operation === undefined ? [] : outcomes.flatMap(outcome => choiceRules(world, operation, outcome.id).map(rule => rule.predicate))
	/** 結果的合成和 `effect` 可能經過的目標（沒有檢查的列、計算沒有做完時）：錨點、有結果輸出的表的分支、每一筆 `effect` 和它們連到的 Predicate 的閉包。 */
	const operationTargetKeys = (): readonly string[] => {
		const keys: string[] = []
		for (const entry of contributors) {
			const table = outcomeOutputsOf(entry.data.decisionTable).length > 0 ? world.decisionTableOf(entry.rule) : undefined
			if (table) keys.push(exampleTargetKey.table(table.id))
			for (const anchor of entry.anchors) {
				keys.push(exampleTargetKey.outcomeAnchor(entry.rule, anchor.index))
				if (anchor.predicate !== undefined) keys.push(...definitionKeysOf(anchor.predicate))
			}
		}
		for (const list of effectsOf.values()) for (const { rule, effect } of list) keys.push(exampleTargetKey.effect(rule, effect.index), ...effectClosureKeys(effect))
		for (const predicate of choicePredicates()) keys.push(...definitionKeysOf(predicate))
		return keys
	}

	/** 一列的位置：`eventPath` 走到的狀態、狀態欄的狀態（預算用完、沒有檢查的列照樣有）。 */
	const positionOf = (row: StoredExamples['rows'][number]): ExampleRowResult['position'] => {
		const states: Record<string, string> = {}
		for (const [, columnId] of stateColumns) {
			const value = row.values[columnId]
			const info = columns.get(columnId)?.info
			if (typeof value === 'string') states[info?.display ?? columnId] = info?.model?.keyOf(value) ?? value
		}
		return { ...(reached ? { reached } : {}), ...(Object.keys(states).length > 0 ? { states } : {}) }
	}

	for (const [rowIndex, row] of examples.rows.entries()) {
		const rowAt = `/examples/rows/${rowIndex}`
		const rowStart = findings.length
		const position = positionOf(row)
		const expectResults = new Map<string, { column: string; display: string; expected: ExampleCellValue; actual?: ExampleCellValue; status: ExampleResultStatus; code?: string }>()
		for (const [columnId, expected] of Object.entries(row.expect)) expectResults.set(columnId, { column: columnId, display: columns.get(columnId)?.info.display ?? columnId, expected, status: 'consistent' })
		const guardResults: { step: number; event: string; table: string; produced?: boolean; status: ExampleResultStatus; code?: string }[] = []
		const tableResults: { table: string; status: ExampleResultStatus; code?: string }[] = []
		const finish = () => results.push({ row: row.id, ...(row.title === undefined ? {} : { title: row.title }), source: row.source, position, expects: [...expectResults.values()], guards: guardResults, tables: tableResults })
		// 一次 validate 共用的總預算用完：這一列和之後的列沒有檢查（檢查沒有完成，11 §7.4）。
		if (budget.remaining <= 0) {
			budgetExhausted = true
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'example.evaluation_incomplete', path: rowAt, message: `The evaluation budget of this validation was used up, so this row and the ${examples.rows.length - rowIndex - 1} after it were not checked (11 §7.4).`, example: { row: row.id, source: row.source, budgetExhausted: true } })
			for (const [index, rest] of examples.rows.entries()) {
				if (index < rowIndex) continue
				results.push({ row: rest.id, ...(rest.title === undefined ? {} : { title: rest.title }), source: rest.source, position: positionOf(rest), expects: Object.entries(rest.expect).map(([column, expected]) => ({ column, display: columns.get(column)?.info.display ?? column, expected, status: 'incomplete' as const, code: 'example.evaluation_incomplete' })), guards: [], tables: [] })
				// 沒有檢查的列在 invariant 錨點的範圍裡算檢查沒有完成（不另外報診斷：上面一筆涵蓋這些列）。
				for (const { anchor, via } of invariantScope(rest)) invariantOutcomes.push({ anchor: anchor.key, predicate: anchor.predicate, row: rest.id, via, status: 'incomplete' })
				// 主張目標（D455 第 (1) 點）：沒有檢查的列不知道會命中什麼；它的預期欄、路徑上的 guard、給齊了輸入的決策表（D380）和範圍裡的 invariant 錨點可能經過的目標
				// 算還沒檢查（記法和檢查過的列沒有做完時相同：表的每個分支和公式、Predicate 欄的閉包，guard 本身，定義的閉包）。
				if (collect) {
					const possible = new Set<string>()
					const visited = new Set<string>()
					const output = (id: string) => {
						const found = worldOutputs(world).get(id)
						if (found) table(found.table)
					}
					const define = (id: string) => {
						for (const key of definitionKeysOf(id)) possible.add(key)
						for (const target of definitionClosure(id).outputs) output(target)
					}
					// 欄是公式、Predicate、由定義算出的名詞或另一張表的輸出時，那個定義或那張表也可能經過。
					const table = (found: WorldDecisionTable) => {
						if (visited.has(found.id)) return
						visited.add(found.id)
						possible.add(exampleTargetKey.table(found.id))
						for (const { source } of tableInputs(found)) {
							const computed = typeof source.noun === 'string' ? graph.computed(source.noun) : undefined
							if (typeof source.output === 'string') output(source.output)
							else if (computed?.kind === 'output') output(computed.target)
							else {
								const definition = computed?.target ?? source.formula ?? source.predicate
								if (typeof definition === 'string') define(definition)
							}
						}
					}
					for (const column of Object.keys(rest.expect)) {
						const info = columns.get(column)?.info
						// 結果欄、after 欄（D464）：結果的合成和 `effect` 可能經過的目標。
						if (info?.kind === 'outcome' || info?.kind === 'after') {
							for (const key of operationTargetKeys()) possible.add(key)
							for (const list of effectsOf.values()) for (const { effect } of list) for (const id of effectOutputs(effect)) output(id)
							for (const predicate of choicePredicates()) for (const id of definitionClosure(predicate).outputs) output(id)
							// after 欄是由定義算出的名詞時（D468），還有它的定義。
							if (info.kind === 'outcome' || !graph.computed(info.target)) continue
						}
						const expected = info ? expectTarget(info.kind === 'after' ? { ...info, kind: 'noun' } : info) : undefined
						if (expected?.kind === 'output' && expected.output) table(expected.output.table)
						else if (expected) define(expected.target)
					}
					for (const step of guardSteps) {
						if (!snapshotAt(step.index)) continue
						possible.add(exampleTargetKey.guard(step.table.id, step.position, eventPath!.lifecycleId))
						table(step.table)
					}
					for (const candidate of candidates) table(candidate)
					for (const { anchor } of invariantScope(rest)) {
						possible.add(exampleTargetKey.invariant(anchor.key))
						for (const key of definitionKeysOf(anchor.predicate)) possible.add(key)
					}
					// 錨在受測的操作上的 invariant：範圍看算出的結果，沒有檢查的列不知道，可能碰到的都算。
					for (const anchor of operationInvariants) {
						possible.add(exampleTargetKey.invariant(anchor.key))
						for (const key of definitionKeysOf(anchor.predicate)) possible.add(key)
					}
					// 操作的結果目標（D491 (2)）：沒有檢查的列可能給任何一個結果。
					if (operation !== undefined) for (const item of outcomes) possible.add(exampleTargetKey.operationOutcome(operation, item.id))
					rowTargets.push({ row: rest.id, hits: [], checks: [], ...(possible.size > 0 ? { unchecked: [...possible] } : {}) })
				}
			}
			break
		}
		const detail = (extra: Partial<ExampleFindingDetail> = {}): ExampleFindingDetail => ({ row: row.id, source: row.source, ...extra })
		/** 這一列已經報過落在不可能的組合的表（D380：同一列同一張表只報一次）。 */
		const infeasibleTables = new Set<string>()
		/** 除了預期欄和算出的不同、表宣告的不可能的組合（{@link legalInput} 另外判斷和主張有關的表），還有別的矛盾（{@link RowsSelecting}）。 */
		let contradicted = false
		const report = (kind: DiagnosticKind, code: string, path: string, message: string, extra: Partial<ExampleFindingDetail> = {}) => {
			const contradiction = kind === 'knownContradiction'
			if (contradiction && code !== 'example.infeasible' && !(code === 'example.mismatch' && path.startsWith(`${rowAt}/expect/`))) contradicted = true
			const full = contradiction ? { ...detail(extra), hint: exampleSourceHint(row.source) } : detail(extra)
			findings.push({ level: 'advisory', kind, code, path, message: contradiction ? `${message} ${full.hint}` : message, example: full })
			mark(code, extra)
		}
		/** 只差清單的順序（11 §2「順序和相同」）：算一致，讀取和試算的結果不變，另外列一筆資訊。 */
		const orderOnly = (path: string, display: string, expected: string, computed: string, extra: Partial<ExampleFindingDetail>) => findings.push({ level: 'advisory', kind: 'information', code: 'example.list_order', path, message: `${display} matches, with the same items in another order: the row expects ${expected}, and the model computes ${computed}. The list does not declare ordered: true, so its order is not compared; declare it on the list if the order means something (11 §2, D498).`, example: detail(extra) })
		/** 讀取和試算的結果跟著診斷（預期欄，或正在檢查的 guard）。 */
		const mark = (code: string, extra: Partial<ExampleFindingDetail>) => {
			const status = STATUS_OF[code] ?? 'notEvaluable'
			if (extra.column !== undefined) {
				const entry = expectResults.get(extra.column)
				if (entry) Object.assign(entry, { status, code })
			}
			else if (extra.layer === 'lifecycle' && guardResults.length > 0) Object.assign(guardResults.at(-1)!, { status, code })
		}
		// 1. 綁定輸入。
		const inputs = new Map<string, unknown>()
		for (const [nounId, columnId] of nounColumns) {
			const value = row.values[columnId]
			const noun = world.noun(nounId)
			if (!noun?.type) continue
			inputs.set(nounId, isRecord(value) && typeof value.fixture === 'string' ? context.fixture(value.fixture)?.value : storedToSchemaValue(value, noun.type, world.universe, world.lists))
		}
		const rowStates = new Map<string, string>()
		for (const [key, columnId] of stateColumns) {
			const value = row.values[columnId]
			if (typeof value === 'string') rowStates.set(key, value)
		}
		// 2–3. 編譯、求值（依需要，每個定義算一次）。
		const values = new Map<string, Promise<DefinitionResult>>()
		/**
		 * 只為操作的結果目標合成結果（D491 (2)，見列的最後）：validate 不做這次合成，所以求值不算「列求值到這個定義」（證據層級，D265）、不記比較（邊界覆蓋），
		 * 扣的是 `outcomeTargetBudget`；命中的目標照記。
		 */
		let targetsOnly = false
		/**
		 * 列填了由環境決定的結果時（D578 (3)），沒有拿來和填的值比對的求值也不算求值到（證據層級）、不記比較，只記命中的目標：結果的合成（{@link composeForGiven}）、只看有沒有落在不可能的
		 * 組合的決策表（D380），和求不出而被排除的 invariant。這時先不記，留下忘掉每一次求值的方法；做完就忘掉，預期欄、`effect` 或 invariant 讀到同一個定義時重新求一次、照舊記，和先後順序無關。
		 */
		let provisional: (() => void)[] | undefined
		/** 開始不算數的求值；回傳的函式結束它。 */
		const pauseCounting = (): (() => void) => {
			const forget: (() => void)[] = provisional = []
			return () => {
				provisional = undefined
				for (const drop of forget) drop()
			}
		}
		/** 不算數的求值讀到的定義（含依賴的），和有人讀的操作後的值經過的 `effect` 讀到的定義：兩邊都有的在列的最後補算求值到。 */
		const uncountedDefinitions = new Set<string>()
		const effectDefinitions = new Set<string>()
		/** 這一次求值算不算數。 */
		const counted = () => !targetsOnly && provisional === undefined
		/** 不算數的時候求完值的定義（公式的值不進邊界覆蓋）。 */
		const uncountedSettled = new Set<string>()
		/** 求完值的定義（收集時讀）。 */
		const settled = new Map<string, DefinitionResult>()
		/** 正在求值的定義和決策表（依賴繞回自己時不再往下算：循環是 B 級，由依賴圖報，D468）。 */
		const evaluating = new Set<string>()
		const deciding = new Set<string>()
		const readDefinitions = new Map<string, Map<string, unknown[]>>()
		const noteRead = (definition: string, nouns: Iterable<string>, valueOf: (noun: string) => unknown) => {
			let read = readDefinitions.get(definition)
			if (!read) readDefinitions.set(definition, read = new Map())
			for (const noun of nouns) {
				const value = valueOf(noun)
				if (value === undefined) continue
				const known = read.get(noun)
				if (!known) read.set(noun, [value])
				else if (!known.includes(value)) known.push(value)
			}
		}
		const comparisons: { definition: string; path: string; item?: number; left: string | boolean; right: string | boolean }[] = []
		const tableValues = new Map<string, ReadonlyMap<string, unknown>>()
		const expectedDefinitions: string[] = []
		const decidedOutputs: { table: string; inputs: Readonly<Record<string, unknown>>; outputs: Readonly<Record<string, unknown>> }[] = []
		/** 這一列命中的主張目標、它的檢查，和每個真正求值的定義經過的目標（實際讀到值的定義和算到的比較；D455 第 (1) 點，只在收集時）。 */
		const hits = new Set<string>()
		const checks: ExampleTargetCheck[] = []
		/** 這一列沒有檢查、可能經過的目標（只為結果目標的合成預算用完時，只有操作的結果目標）。 */
		const uncheckedTargets: string[] = []
		/** key 是定義和時刻：同一個定義用操作前、操作後的值（或路徑的不同步）求，經過的可能不同。 */
		const traces = new Map<string, DefinitionTrace>()
		/** 輸入求不出、沒有求值的定義：給得出來的那些輸入經過的目標（key 和 {@link traces} 相同）。 */
		const stopped = new Map<string, readonly string[]>()
		/** 每張表在每個時刻的 match 經過的目標（key 是表和時刻）。 */
		const tableTargets = new Map<string, TableTargets>()
		/** 值不跟著路徑的 Lifecycle 變的定義、表每一步都一樣：統一用最後一步，不每一步重算。 */
		const definitionMoment = (id: string, step: number) => step === finalCount || step === AFTER || !eventPath || readsLifecycle(world, { kind: 'definition', id }, eventPath.lifecycleId) ? step : finalCount
		const tableMoment = (table: WorldDecisionTable, step: number) => step === finalCount || step === AFTER || !eventPath || tableReadsLifecycle(table, eventPath.lifecycleId, world) ? step : finalCount
		type Through = Readonly<{ passed: readonly string[]; attempted: readonly string[] }>
		/**
		 * 一次計算在 `step` 讀到的一個輸入經過的目標（D476 (A)）：操作後的名詞是算它的 `effect` 和它們讀到的，決策表的輸出是決定結果的分支和那張表的欄讀到的；這一列給的值沒有。
		 */
		const throughInput = (read: ReadTarget, step: number): Through => {
			if (read.kind === 'output') {
				const table = worldOutputs(world).get(read.id)?.table
				const found = table && tableTargets.get(`${table.id}\u0000${tableMoment(table, step)}`)
				return found ? { passed: [...found.direct, ...found.upstream], attempted: found.attempted } : { passed: [], attempted: [] }
			}
			if (read.kind !== 'noun' || step !== AFTER) return { passed: [], attempted: [] }
			return { passed: [...afterEffects.get(read.id) ?? [], ...afterReads.get(read.id) ?? []], attempted: attemptedAfter(read.id) }
		}
		/** 預期欄和路徑上的 guard 的檢查：結果（讀取和試算的狀態）在這一列的比對都做完之後才定。 */
		const pendingChecks: { shown: Readonly<{ status: ExampleResultStatus }>; direct: readonly string[]; upstream: readonly string[]; attempted: readonly string[] }[] = []
		/**
		 * 一個定義在 `step` 的計算經過的目標，分成直接寫預期值的（`direct` 裡的定義和它們的門檻）和上游的：求值了就是實際讀到的，也沿著讀到的輸入往上（{@link throughInput}）；缺輸入、編
		 * 譯不過時不知道，算它的閉包裡的每個定義（和裡面的門檻）。
		 */
		const traceOf = (id: string, direct: ReadonlySet<string>, step: number): TableTargets => {
			const key = `${id}\u0000${definitionMoment(id, step)}`
			const trace = traces.get(key)
			if (!trace) return { direct: [], upstream: [], attempted: [...definitionKeysOf(id), ...stopped.get(key) ?? []] }
			const own: string[] = []
			const upstream: string[] = []
			for (const definition of trace.definitions) (direct.has(definition) ? own : upstream).push(exampleTargetKey.definition(definition))
			for (const [key, definition] of trace.thresholds) (direct.has(definition) ? own : upstream).push(key)
			const inputs = trace.inputs.map(read => throughInput(read, step))
			return { direct: own, upstream: [...upstream, ...inputs.flatMap(input => input.passed)], attempted: [...trace.attempted, ...inputs.flatMap(input => input.attempted)] }
		}
		/**
		 * 一個定義在路徑的第 `moment` 步的值（D468：讀決策表輸出的定義，值跟著那張表在那一步的決定；不讀輸出的定義每一步都一樣）。預期欄、invariant 讀最後一步。
		 */
		const evaluate = (id: string, step: number = finalCount): Promise<DefinitionResult> => {
			const moment = definitionMoment(id, step)
			const key = `${id}\u0000${moment}`
			if (evaluating.has(key)) return Promise.resolve({ failed: 'depends on itself (a dependency cycle; validate reports it, D468)' })
			let found = values.get(key)
			if (!found) {
				evaluating.add(key)
				values.set(key, found = evaluateOnce(id, moment).finally(() => evaluating.delete(key)))
				provisional?.push(() => values.delete(key))
			}
			return found
		}
		/**
		 * 一個輸入名詞的值（D468）：由定義算出的名詞照它的定義算（指到決策表的輸出時照那張表決定），其他名詞是這一列給的值。值照名詞的 JSON Schema 寫（求值的輸入）。
		 */
		type InputValue = Readonly<{ value: unknown } | { missing: readonly string[] } | { failed: string; incomplete?: true; unverifiable?: true; outOfRange?: true; conflict?: true }>
		const nounInput = async (nounId: string, moment: number): Promise<InputValue> => {
			const definition = graph.computed(nounId)
			const noun = world.noun(nounId)
			// 名詞的 `definedBy` 在循環上（D468）：它不是這一列給的值，指出循環，不說它不是輸入欄。
			const cycle = definition ? undefined : graph.cycles.find(found => found.nodes.some(node => node.kind === 'noun' && node.id === nounId))
			if (cycle) return { failed: `the noun ${world.keyOf(nounId) ?? nounId} is on a dependency cycle (${[...cycle.nodes, cycle.nodes[0]!].map(node => graphNodeName(world, node)).join(' → ')}); validate reports it (D468)` }
			// 受測的操作會回傳、沒有 `definedBy` 的名詞：操作前沒有值；操作後只有回傳它的結果之後有。
			if (returned.has(nounId)) {
				if (moment !== AFTER) return { failed: `${opKey} returns ${world.keyOf(nounId) ?? nounId}, so it has no value before ${opKey}` }
				const after = await returnedAfter(nounId)
				if (after === 'absent') return mayLack(noun?.type) ? { value: null } : { failed: await notReturned(nounId) }
				if (after !== 'returned') return after
			}
			if (!definition || !noun?.type) {
				// 受測的操作之後（D464 (1)）：名詞是 after 的值。
				if (moment === AFTER) return afterInput(nounId)
				return beforeValue(nounId)
			}
			const shown = world.keyOf(nounId) ?? nounId
			if (definition.kind === 'output') {
				const decided = await outputInput(definition.target, moment)
				return 'stored' in decided ? { value: storedToSchemaValue(decided.stored, noun.type, world.universe, world.lists) } : decided
			}
			const result = await evaluate(definition.target, moment)
			if (result.missing) return { missing: result.missing }
			if (result.failed !== undefined) return { failed: `the noun ${shown} is computed by ${world.keyOf(definition.target) ?? definition.target}, which ${result.failed}`, ...(result.incomplete ? { incomplete: true as const } : {}), ...(result.unverifiable ? { unverifiable: true as const } : {}), ...(result.outOfRange ? { outOfRange: true as const } : {}), ...(result.conflict ? { conflict: true as const } : {}) }
			if (result.value?.status !== 'value') return { failed: `the noun ${shown} is computed by ${world.keyOf(definition.target) ?? definition.target}, which fails (${result.value?.status === 'failed' ? `${result.value.code}: ${result.value.message}` : 'no value'})`, ...(result.value?.status === 'failed' && result.value.code === 'EVALUATION_LIMIT' ? { incomplete: true as const } : {}) }
			return { value: result.value.value }
		}
		/** 決策表輸出的值（D468）：照那張表在這一列、路徑第 `moment` 步的決定（下游在哪一步讀，就用那一步的快照）；值是存放的寫法（enum 是 ID）。 */
		const outputInput = async (outputId: string, moment: number): Promise<Readonly<{ stored: unknown } | { missing: readonly string[] } | { failed: string; incomplete?: true; unverifiable?: true }>> => {
			const output = worldOutputs(world).get(outputId)
			if (!output) return { failed: `the decision table output ${outputId} does not resolve` }
			const outcome = await decide(output.table, moment)
			const name = `${output.table.key}.${output.key}`
			switch (outcome.status) {
				case 'decided': {
					const value = outcome.outputs.get(outputId)
					return value === undefined ? { failed: `the decision table ${output.table.key} decides no ${name}` } : { stored: value }
				}
				case 'missing': return { missing: outcome.inputs }
				case 'failed': return { failed: `${name} cannot be decided: ${outcome.reason}`, ...(outcome.incomplete ? { incomplete: true as const } : {}), ...(outcome.unverifiable ? { unverifiable: true as const } : {}) }
				case 'gap': return { failed: `no rule of the decision table ${output.table.key} handles this row's combination, so ${name} has no answer` }
				case 'infeasible': return { failed: `this row falls in a combination the decision table ${output.table.key} declares infeasible, so ${name} has no answer` }
				default: return { failed: `the rules of the decision table ${output.table.key} that match this row disagree, so ${name} has no single answer` }
			}
		}
		const evaluateOnce = async (id: string, moment: number): Promise<DefinitionResult> => {
			const ready = preparedOf(id)
			let result: DefinitionResult
			if (!ready.ok) {
				const limit = ready.diagnostics.some(item => LIMIT_CODES.includes(item.code))
				result = { failed: limit ? `it is over the compile limits (${ready.diagnostics.map(item => item.message).join('; ')})` : `it does not compile (${ready.diagnostics.map(item => item.message).join('; ')}); validate reports why`, ...(limit ? { incomplete: true as const } : {}) }
			}
			else {
				// 輸入：這一列給的名詞、照定義算的名詞和決策表的輸出（D468）。
				const given: Record<string, unknown> = {}
				const missing: string[] = []
				let failure: Extract<InputValue, { failed: string }> | undefined
				for (const noun of ready.nouns) {
					const value = await nounInput(noun, moment)
					if ('value' in value) given[noun] = value.value
					else if ('missing' in value) missing.push(...value.missing)
					else failure ??= value
				}
				for (const output of ready.outputs) {
					const value = await outputInput(output, moment)
					const type = worldOutputs(world).get(output)?.type
					if ('stored' in value) given[output] = type ? storedToSchemaValue(value.stored, type, world.universe) : value.stored
					else if ('missing' in value) missing.push(...value.missing)
					else failure ??= value
				}
				// Lifecycle 的狀態（D463 (2)，11 §7.3〔推得：D463〕）：先用同一份 Lifecycle、同一個 member 的狀態欄，沒有時用 `eventPath` 走到那一步的快照，都沒有時是缺輸入。
				for (const variable of ready.states.values()) {
					// 操作之後（D493 (1)(3)）：受測的操作觸發的 Lifecycle 讀操作後的快照。
					const after = moment === AFTER ? await afterState(variable.lifecycleId, variable.member) : 'unchanged'
					if (after !== 'unchanged') {
						if ('state' in after) given[variable.input] = after.state
						else failure ??= after
						continue
					}
					const value = rowStates.get(stateKey(variable.lifecycleId, variable.member)) ?? snapshotState(variable.lifecycleId, variable.member, moment)
					if (value !== undefined) given[variable.input] = value
					else missing.push(stateInputName(variable.lifecycleId, variable.member))
				}
				if (collect && (failure || missing.length > 0)) {
					const inputs = [...[...ready.nouns].map((noun): ReadTarget => ({ kind: 'noun', id: noun })), ...[...ready.outputs].map((output): ReadTarget => ({ kind: 'output', id: output }))]
					stopped.set(`${id}\u0000${moment}`, inputs.map(read => throughInput(read, moment)).flatMap(({ passed, attempted }) => [...passed, ...attempted]))
				}
				if (failure) result = { failed: failure.failed, ...(failure.incomplete ? { incomplete: true as const } : {}), ...(failure.unverifiable ? { unverifiable: true as const } : {}), ...('outOfRange' in failure && failure.outOfRange ? { outOfRange: true as const } : {}), ...('conflict' in failure && failure.conflict ? { conflict: true as const } : {}) }
				else if (missing.length > 0) result = { missing: [...new Set(missing)] }
				else {
					// 真正求值時才算「列求值到這個定義」（證據層級，D265）：缺輸入、編譯不過時不算。
					if (counted()) reach(id)
					else if (provisional) for (const definition of closureOf(world, [id]).definitions) uncountedDefinitions.add(definition)
					;(targetsOnly ? outcomeTargetBudget : budget).remaining -= EVALUATION_COST
					// 這個結果有筆數會變的改法時，只屬於這一次呼叫的參數的 ref 可能指到已經移除的筆，不檢查（{@link callOnly}）。
					const changedBy = moment === AFTER && resizing.size > 0 ? (await actualOutcome()).id : undefined
					const before = changedBy === undefined ? [] : callOnly(world, operation!, effectsOf.get(changedBy) ?? []).filter(noun => ready.nouns.has(noun))
					const outcome = context.evaluations ? evaluateMemoized(context.evaluations, ready, given, before) : ready.evaluate(given, before)
					// 超過 bedrock 的上限（例如 list 的項目數超過 `maxListItems`，`expression.evaluation_limit`）是檢查沒有完成，不是未完成（11 §7.4）。
					// 懸空的參照（例如錨點的 `predicate` 指到不存在的定義，`anchor.predicate_missing`）沒有結果：求不出，不是例外（PR #296 review）。
					const computed = outcome.ok ? outcome.results.get(id) : undefined
					result = outcome.ok ? (computed === undefined ? { failed: `${world.keyOf(id) ?? id} is not a definition of the model; validate reports the dangling reference` } : { value: computed }) : { failed: outcome.diagnostics.map(item => item.message).join('; '), ...(outcome.diagnostics.some(item => LIMIT_CODES.includes(item.code)) ? { incomplete: true as const } : {}) }
					if (collect) {
						// 命中、經過的只算實際讀到值的定義（`if` 沒走到的一邊不算）；中途失敗時還沒算到的算求不出值。
						const trace = traceFrom(id, outcome, () => definitionKeysOf(id))
						traces.set(`${id}\u0000${moment}`, trace)
						// 邊界覆蓋的定義和比較也只算讀到的（D328）：依賴的定義 bedrock 一律先算好，沒讀到的也有比較。
						// 讀到的定義都有值，用不到 `attempted`，所以給空的閉包。
						if (counted()) for (const definition of trace.definitions) noteRead(definition, traceFrom(definition, outcome, () => []).inputs.flatMap(item => item.kind === 'noun' ? [item.id] : []), noun => given[noun])
						if (outcome.ok && counted()) for (const record of outcome.comparisons ?? []) if (trace.definitions.has(record.definition)) comparisons.push({ definition: record.definition, path: record.path, ...(record.item === undefined ? {} : { item: record.item }), left: record.left, right: record.right })
						if (moment === AFTER) for (const read of trace.inputs) if (read.kind === 'noun') countAfterComparisons(read.id)
						for (const definition of trace.definitions) hits.add(exampleTargetKey.definition(definition))
						for (const key of trace.thresholds.keys()) hits.add(key)
					}
				}
			}
			// 算數的蓋過不算數的，反過來不行：和先後順序無關。
			if (!settled.has(id) || (counted() ? moment === finalCount || uncountedSettled.has(id) : uncountedSettled.has(id) && moment === finalCount)) {
				settled.set(id, result)
				if (counted()) uncountedSettled.delete(id)
				else uncountedSettled.add(id)
			}
			return result
		}
		const nounNames = (ids: readonly string[]) => ids.map(id => world.keyOf(id) ?? id).join(', ')
		/** `eventPath` 走到第 `moment` 步時，那份 Lifecycle 的 member（根是 FSM 時沒有）所在的狀態；路徑不是這份 Lifecycle、走不到或沒有那個 member 時是 undefined。 */
		const snapshotState = (lifecycleId: string, member: readonly string[] | undefined, moment: number): string | undefined => {
			if (!eventPath || eventPath.lifecycleId !== lifecycleId) return undefined
			const wanted = (member ?? []).join('/')
			return snapshotAt(moment)?.find(state => (state.member ?? []).join('/') === wanted)?.state
		}
		/** 缺的狀態在訊息裡的寫法：`state of <Lifecycle 的 member 顯示>`。 */
		const memberName = (lifecycleId: string, member: readonly string[] | undefined): string => {
			const model = lifecycleOf(lifecycleId)?.model
			return model ? (member && member.length > 0 ? model.displayMember(member) : model.doc.machines[model.doc.root]?.key ?? lifecycleId) : lifecycleId
		}
		const stateInputName = (lifecycleId: string, member: readonly string[] | undefined): string => `the state of ${memberName(lifecycleId, member)} (no state column of it, and the eventPath does not reach it)`
		/** 推出的 guard 的一個變數在路徑第 `step` 步的值（存放的寫法）；`free` 是只有文字的錨點（投影掉），`freeOrUnanswered` 是有的參數會讓它求不出；`wavers` 是值和參數無關，但是有的參數會讓它求不出的原因。 */
		const derivedValue = async (key: string, step: number): Promise<Readonly<{ value: StoredInput; wavers?: string } | { missing: string } | { failed: string; incomplete?: true }> | 'free' | 'freeOrUnanswered'> => {
			if (pathDerived?.status !== 'complete') return 'free'
			const variable = pathDerived.variables.get(key)
			const display = variable?.display ?? key
			if (pathDerived.selfMembers.has(key)) {
				const member = pathDerived.selfMembers.get(key)
				const state = snapshotAt(step)?.find(item => sameMember(item.member, member))?.state
				return state === undefined ? { missing: `the state of ${memberName(eventPath!.lifecycleId, member)}` } : { value: state }
			}
			// 沿定義讀這份 Lifecycle 狀態的欄（D503 (3)）：那一步的狀態代進去就有值的用它；還要看那個操作的參數的投影掉；代不出來、或不確定求不求得出的報沒有算出來，不能安靜通過（D523）；其他的照那一步的狀態求值。
			const follows = pathDerived.stateful.get(key)
			let wavers: string | undefined
			if (follows && follows.params.size > 0) {
				const at = await sourceAtState(world, follows.source, eventPath!.lifecycleId, snapshotAt(step) ?? [], context.lifecycleDomains)
				const failed = (reason: string) => ({ failed: `${display} changes with the state of the Lifecycle, and ${reason}` })
				if (at.status === 'unknown') return failed(at.reason)
				const reads = at.status === 'condition' ? nounsInCondition(world, at.condition) : undefined
				const open = at.status === 'condition' && (!reads || [...reads].some(noun => follows.params.has(noun)))
				if (at.doubt !== undefined && (at.status === 'value' || open)) return failed(at.doubt)
				if (at.status === 'value') return { value: at.value }
				if (open) return conditionDefined(world, at.condition) === TRUE ? 'free' : 'freeOrUnanswered'
				// 剩下的條件不看參數，被省掉的那一段會：這一列那一欄的值不是這次呼叫的參數，不能說它求得出（D565 (3)）。
				if (at.doubtOn?.some(condition => [...nounsInCondition(world, condition) ?? follows.params].some(noun => follows.params.has(noun)))) wavers = failed(at.doubt!).failed
			}
			const [kind, target, member] = (follows ? [follows.source.kind, follows.source.target, undefined] : key.split('\u0000')) as [string, string, string | undefined]
			// 沒給（D498 (1)）是 {@link NO_VALUE}。
			const asStored = (value: unknown): StoredInput => value === null ? NO_VALUE : variable?.type.type === 'enum' && typeof value === 'string' && !isUuidV7(value) ? variable.type.values.find(item => item.value === value)?.id ?? value : value as StoredValue
			switch (kind) {
				case 'text': return 'free'
				case 'lifecycle': {
					const state = rowStates.get(stateKey(target, member ? member.split('.').filter(item => item !== '') : undefined))
					return state === undefined ? { missing: display } : { value: state }
				}
				case 'noun': {
					const found = await nounInput(target, step)
					if ('value' in found) return { value: asStored(found.value), ...(wavers === undefined ? {} : { wavers }) }
					if ('missing' in found) return { missing: graph.computed(target) ? `${display} (needs ${nounNames(found.missing)})` : display }
					return { failed: found.failed, ...(found.incomplete ? { incomplete: true as const } : {}) }
				}
				case 'output': {
					const found = await outputInput(target, step)
					if ('stored' in found) return { value: found.stored as StoredValue, ...(wavers === undefined ? {} : { wavers }) }
					if ('missing' in found) return { missing: `${display} (needs ${nounNames(found.missing)})` }
					return { failed: found.failed, ...(found.incomplete ? { incomplete: true as const } : {}) }
				}
				default: {
					const result = await evaluate(target, step)
					if (result.missing) return { missing: `${display} (needs ${nounNames(result.missing)})` }
					if (result.failed !== undefined) return { failed: `the ${kind} ${display} ${result.failed}`, ...(result.incomplete ? { incomplete: true as const } : {}) }
					if (result.value?.status !== 'value') return { failed: `the ${kind} ${display} fails (${result.value?.status === 'failed' ? `${result.value.code}: ${result.value.message}` : 'no value'})`, ...(result.value?.status === 'failed' && result.value.code === 'EVALUATION_LIMIT' ? { incomplete: true as const } : {}) }
					return { value: asStored(result.value.value), ...(wavers === undefined ? {} : { wavers }) }
				}
			}
		}
		// ---- 受測的操作觸發的事件（D463 (3)、D493，見檔頭）：操作之前的快照、事件可不可用和操作後的快照 ----
		type Candidates = BeforeCandidates
		const beforeMemo = new Map<string, Candidates>()
		/** 操作之前一份 Lifecycle 可能的快照（見檔頭）。`created` 是同一個結果 `creates` 它（從初始狀態，D493 (3)）。 */
		const beforeRows = (lifecycleId: string, created: boolean): Candidates => {
			const memoKey = `${lifecycleId}\u0000${created}`
			const known = beforeMemo.get(memoKey)
			if (known) return known
			let found: Candidates
			const entry = lifecycleOf(lifecycleId)
			const reach = entry?.model && !entry.deleted ? lifecycleReach(entry.model) : undefined
			if (!reach || reach.status === 'invalid') found = { reason: `the Lifecycle ${lifecycleId} does not resolve or its model is not valid` }
			else if (reach.status === 'incomplete') found = { reason: `listing the reachable states of the Lifecycle ${lifecycleId} went over the check budget`, incomplete: true }
			else {
				// 一部分候選快照的狀態（訊息用）：每個快照寫出葉子狀態。
				const model = entry!.model!
				const describe = (rows: readonly number[]) => `the state${rows.length === 1 ? '' : 's'} ${rows.map(at => reach.rows[at]!.keys.map(key => model.displayCompiledState(key)).join(' + ')).join(', ')} of the Lifecycle ${lifecycleId}`
				if (created) found = { reach, rows: [0], given: 'its initial state (the outcome creates it)', describe }
				else {
					const states: GivenState[] = []
					for (const [, columnId] of stateColumns) {
						const info = columns.get(columnId)?.info
						const value = row.values[columnId]
						if (info?.target === lifecycleId && typeof value === 'string') states.push({ ...(info.member ? { member: info.member } : {}), state: value })
					}
					if (states.length > 0) found = { reach, rows: candidateRows(reach, { states }), given: 'the state columns of this row', describe }
					else if (eventPath?.lifecycleId === lifecycleId) {
						const walked = snapshotAt(finalCount)
						found = walked ? { reach, rows: candidateRows(reach, { states: walked, exact: true }), given: 'the state the eventPath reaches', describe } : { reason: 'the eventPath of the Lifecycle is not walked' }
					}
					else found = { reach, rows: reach.rows.map((_, at) => at), given: 'any reachable state (no state column of it, and no eventPath)', describe }
				}
			}
			beforeMemo.set(memoKey, found)
			return found
		}
		const triggeredName = (event: StoredOutcomeEvent) => lifecycleOf(event.lifecycleId)?.model?.eventKey(event.event) ?? event.event
		/** 合成出的結果照事件可不可用換掉（D493 (2)）。 */
		const resolveEvents = (composed: OutcomeResult): OutcomeResult => {
			if (composed.id === undefined || !tested) return composed
			// 可能經過的結果的 `events`、`creates` 讀不懂（手改 Git，A 級已經報了）：會不會換掉、換成什麼都不知道。
			const reachable = replacementsFrom(tested, [composed.id])
			const broken = outcomes.find(item => reachable.has(item.id) && outcomeEventsRepaired(item))
			if (broken) return { reason: `the events of the outcome ${broken.key} cannot be read (validate reports it)`, parts: composed.parts }
			// 同一份 Lifecycle 的事件從操作之前的快照依序判斷，不同的 Lifecycle 各自判斷；候選的快照各自換，全部一致才算得出（D494）。
			const resolved = resolveFromCandidates(tested, composed.id, beforeRows, triggeredName)
			if ('id' in resolved) return resolved.replaced.length === 0 ? composed : { ...composed, id: resolved.id, replaced: resolved.replaced }
			return { reason: resolved.reason, ...(resolved.incomplete ? { incomplete: true as const } : {}), parts: composed.parts }
		}
		type AfterState = Readonly<{ state: string }> | Readonly<{ failed: string; incomplete?: true; unverifiable?: true }> | 'unchanged'
		const afterMemo = new Map<string, Promise<Readonly<{ reach: Extract<LifecycleReach, { status: 'complete' }>; rows: readonly number[] }> | Readonly<{ failed: string; incomplete?: true; unverifiable?: true }> | 'unchanged'>>()
		/** 操作後一份 Lifecycle 的快照（D493 (1)(3)）：算出的結果沒有觸發它、也沒有 `creates` 它時不變。 */
		const afterRows = (lifecycleId: string) => {
			let found = afterMemo.get(lifecycleId)
			if (!found) afterMemo.set(lifecycleId, found = (async () => {
				if (!touched.has(lifecycleId)) return 'unchanged' as const
				const outcome = await actualOutcome()
				if (outcome.id === undefined) return { failed: `the outcome of ${opKey} cannot be computed (${outcome.reason})`, ...(outcome.incomplete ? { incomplete: true as const } : {}), ...(outcome.unverifiable ? { unverifiable: true as const } : {}) }
				const record = outcomes.find(item => item.id === outcome.id)!
				const events = (record.events ?? []).filter(event => event.lifecycleId === lifecycleId)
				const created = record.creates === lifecycleId
				if (events.length === 0 && !created) return 'unchanged' as const
				const before = beforeRows(lifecycleId, created)
				if ('reason' in before) return { failed: `the state of the Lifecycle ${lifecycleId} before ${opKey} is unknown (${before.reason})`, ...(before.incomplete ? { incomplete: true as const } : {}) }
				const rows = fireEvents(before.reach, before.rows, events.map(event => event.event))
				if (rows.length === 0) return { failed: `the events ${events.map(triggeredName).join(', ')} that ${record.key} triggers cannot be taken one after another from ${before.given}` }
				return { reach: before.reach, rows }
			})())
			return found
		}
		/** 操作後一份 Lifecycle 的一個 member 的狀態（`unchanged`：照操作之前的讀法）。 */
		const afterState = async (lifecycleId: string, member: readonly string[] | undefined): Promise<AfterState> => {
			const found = await afterRows(lifecycleId)
			if (found === 'unchanged' || 'failed' in found) return found
			const state = stateAt(found.reach, found.rows, member)
			if (state !== undefined) return { state }
			return { failed: `the state of ${memberName(lifecycleId, member)} after ${opKey} is not one state: the state before it is not known well enough (give a state column or an eventPath of that Lifecycle)` }
		}
		// ---- 受測的操作（D464 (1)，見檔頭）：結果的合成、`effect` 和 after ----
		const opKey = operation === undefined ? '' : operationName(world, operation)
		const outcomeKey = (id: unknown) => typeof id === 'string' ? outcomes.find(item => item.id === id)?.key ?? id : String(id)
		/** 合成裡一個錨點或一張有結果輸出的表對這一列的結果（主張目標用）：`state` 是通過、給出失敗、求不出。 */
		type OutcomePart = Readonly<{ key: string; outcome?: string; predicate?: string; state: 'pass' | 'fail' | 'unknown'; table?: TableTargets }>
		/** 這一列算出的結果（`id`），或求不出的原因（`unverifiable`：擋住的都是只有文字的錨點，「已表達、模型不可驗」，D455 (3)、D489 (1)）。 */
		/** `given`：結果是列填的、由環境決定的那一個，不是合成出來的（D578 (3)）；`parts` 照舊是合成經過的地方。 */
		type OutcomeResult = Readonly<{ id?: string; reason?: string; incomplete?: true; unverifiable?: true; parts: readonly OutcomePart[]; replaced?: readonly string[]; given?: true }>
		let composedMemo: Promise<OutcomeResult> | undefined
		/** 模型合成的結果：合成之後照事件可不可用換掉（D493 (2)）；`replaced` 是被換掉的結果。 */
		const composedOutcome = (): Promise<OutcomeResult> => composedMemo ??= typeof expectedOutcome === 'string' && givenElsewhere.has(expectedOutcome) ? composeForGiven(expectedOutcome) : composeOutcome().then(resolveEvents)
		/** 列填了由環境決定的結果時的合成：模型算出的就是它時照一般的比對，再合成一次、照舊記；不是時合成的求值不算數（`provisional`）。 */
		const composeForGiven = async (given: string): Promise<OutcomeResult> => {
			const resume = pauseCounting()
			const composed = resolveEvents(await composeOutcome())
			resume()
			return composed.id === given ? resolveEvents(await composeOutcome()) : composed
		}
		let outcomeMemo: Promise<OutcomeResult> | undefined
		/** 這一列的結果：模型合成的；列填了由環境決定的結果、合成的不是它時，是填的那一個照事件可不可用換過之後的（D578 (3)）。 */
		const actualOutcome = (): Promise<OutcomeResult> => outcomeMemo ??= composedOutcome().then((composed) => {
			if (typeof expectedOutcome !== 'string' || !givenElsewhere.has(expectedOutcome) || composed.id === expectedOutcome) return composed
			return { ...resolveEvents({ id: expectedOutcome, parts: composed.parts }), given: true }
		})
		/** 一張有結果輸出的表沒有決定時的原因。 */
		const tableReason = (outcome: Exclude<TableOutcome, { status: 'decided' }>, table: WorldDecisionTable): string => {
			switch (outcome.status) {
				case 'gap': return `no rule of the decision table ${table.key} handles this row's combination`
				case 'infeasible': return `this row falls in a combination the decision table ${table.key} declares infeasible`
				case 'contradiction': return `the rules of the decision table ${table.key} that match this row disagree`
				default: return outcome.reason
			}
		}
		/** 有結果輸出的表適用這個操作的列輸出的值（結果的 ID；不一定是這個操作的結果）。 */
		const tableGives = (entry: (typeof contributors)[number], table: WorldDecisionTable, output: string): readonly string[] => {
			const column = operationColumnOf(entry.data.decisionTable)
			const deciding = decidingOperations(entry.data.anchors)
			return (Array.isArray(table.table.rules) ? table.table.rules : []).flatMap((rule) => {
				const value = isRecord(rule) && isRecord(rule.then) && operation !== undefined && rowOperations(rule.when, column, deciding).includes(operation) ? rule.then[output] : undefined
				return typeof value === 'string' ? [value] : []
			})
		}
		const composeOutcome = async (): Promise<OutcomeResult> => {
			const parts: OutcomePart[] = []
			if (!tested || operation === undefined) return { reason: 'there is no operation under test', parts }
			const failures: string[] = []
			/** 求不出的錨點和表：它們可能給的失敗結果（`any` 是不知道）。 */
			const unknown: { possible: ReadonlySet<string> | 'any'; reason: string; incomplete?: true; unverifiable?: true }[] = []
			const decidedSuccesses = new Set<string>()
			let successUnknown = false
			for (const entry of contributors) {
				const output = outcomeOutputsOf(entry.data.decisionTable)[0]
				const table = output === undefined ? undefined : world.decisionTableOf(entry.rule)
				if (output !== undefined) {
					// 有結果輸出的表（D489 (2)）：照它對這一列的決定，操作欄的值是受測的操作。
					if (!table || table.deleted) {
						unknown.push({ possible: 'any', reason: `the decision table of the Rule ${entry.rule} does not resolve` })
						continue
					}
					const decided = await decide(table, finalCount)
					const key = exampleTargetKey.table(table.id)
					if (decided.status === 'decided') {
						const value = decided.outputs.get(output)
						const found = typeof value === 'string' ? outcomes.find(item => item.id === value) : undefined
						parts.push({ key, ...(found ? { outcome: found.id } : {}), state: found?.kind === 'failure' ? 'fail' : found ? 'pass' : 'unknown', ...(decided.targets ? { table: decided.targets } : {}) })
						if (!found) unknown.push({ possible: 'any', reason: `the decision table ${table.key} decides no outcome of ${opKey} for this row` })
						else if (found.kind === 'failure') failures.push(found.id)
						else decidedSuccesses.add(found.id)
						continue
					}
					parts.push({ key, state: 'unknown', ...(decided.targets ? { table: decided.targets } : {}) })
					// 表沒有決定：它可能給的是適用這個操作的列輸出的結果。
					const possible = new Set<string>()
					// 輸出的結果不是這個操作的結果（`decision_table.outcome_missing`）時，表可能給什麼都不知道。
					let danglingOutput = false
					for (const value of tableGives(entry, table, output)) {
						const found = outcomes.find(item => item.id === value)
						if (found?.kind === 'failure') possible.add(found.id)
						else if (found) successUnknown = true
						else danglingOutput = true
					}
					unknown.push({ possible: danglingOutput ? 'any' : possible, reason: tableReason(decided, table), ...(decided.status === 'failed' && decided.incomplete ? { incomplete: true as const } : {}) })
					continue
				}
				for (const anchor of entry.anchors) {
					if (anchor.outcome === undefined) continue
					const key = exampleTargetKey.outcomeAnchor(entry.rule, anchor.index)
					// 錨點的 `outcome` 不是這個操作的結果（`anchor.outcome_missing`）：它不成立時給的結果不知道，這一列求不出，不能當成通過（PR #296 review）。
					const dangling = !outcomeOrder.has(anchor.outcome)
					const danglingReason = `the ${anchor.kind} anchor at /anchors/${anchor.index} of the Rule ${entry.rule} gives ${anchor.outcome}, which is not an outcome of ${opKey}; validate reports anchor.outcome_missing`
					if (dangling && anchor.predicate === undefined) {
						parts.push({ key, state: 'unknown' })
						unknown.push({ possible: 'any', reason: danglingReason })
						continue
					}
					if (anchor.predicate === undefined) {
						// 只有文字的錨點：模型不知道它通不通過（D489 (1)）。
						parts.push({ key, outcome: anchor.outcome, state: 'unknown' })
						unknown.push({ possible: new Set([anchor.outcome]), reason: `the ${anchor.kind} anchor at /anchors/${anchor.index} of the Rule ${entry.rule} is text only (no Predicate), so the model cannot tell whether it gives ${outcomeKey(anchor.outcome)}`, unverifiable: true })
						continue
					}
					const result = await evaluate(anchor.predicate, finalCount)
					const value = result.value?.status === 'value' ? result.value.value : undefined
					if (typeof value === 'boolean' && dangling) {
						parts.push({ key, predicate: anchor.predicate, state: value ? 'pass' : 'unknown' })
						if (collect && value) hits.add(key)
						if (!value) unknown.push({ possible: 'any', reason: danglingReason })
						continue
					}
					if (typeof value === 'boolean') {
						// Predicate 是通過的條件（D489）：不成立時給錨點的 `outcome`。
						parts.push({ key, outcome: anchor.outcome, predicate: anchor.predicate, state: value ? 'pass' : 'fail' })
						if (collect) hits.add(key)
						if (!value) failures.push(anchor.outcome)
						continue
					}
					parts.push({ key, ...(dangling ? {} : { outcome: anchor.outcome }), predicate: anchor.predicate, state: 'unknown' })
					const incomplete = result.incomplete === true || (result.value?.status === 'failed' && result.value.code === 'EVALUATION_LIMIT')
					unknown.push({ possible: dangling ? 'any' : new Set([anchor.outcome]), reason: `the Predicate ${world.keyOf(anchor.predicate) ?? anchor.predicate} of the ${anchor.kind} anchor of the Rule ${entry.rule} cannot be computed (${invariantReason(result, nounNames)})`, ...(incomplete ? { incomplete: true as const } : {}) })
				}
			}
			failures.sort((left, right) => outcomeOrder.get(left)! - outcomeOrder.get(right)!)
			const earliest = failures[0]
			const limit = earliest === undefined ? Number.POSITIVE_INFINITY : outcomeOrder.get(earliest)!
			// 求不出的錨點、表可能給的失敗結果排在已知的失敗前面時，求不出結果（最前面的失敗勝出，D463 (3)）。
			const blocking = unknown.filter(item => item.possible === 'any' || [...item.possible].some(id => (outcomeOrder.get(id) ?? Number.POSITIVE_INFINITY) < limit))
			if (blocking.length > 0) return { reason: blocking.map(item => item.reason).join('; '), ...(blocking.every(item => item.incomplete) ? { incomplete: true as const } : {}), ...(blocking.every(item => item.unverifiable) ? { unverifiable: true as const } : {}), parts }
			if (earliest !== undefined) return { id: earliest, parts }
			// 全部通過：唯一的 `success`；好幾個 `success` 由有結果輸出的表決定（D463 (3)、D489 (2)）。
			const successes = outcomes.filter(item => item.kind === 'success')
			if (successes.length === 1) return { id: successes[0]!.id, parts }
			if (successes.length === 0) return { reason: `${opKey} has no success outcome, and no Rule gives a failure for this row`, parts }
			if (decidedSuccesses.size === 1 && !successUnknown) return { id: [...decidedSuccesses][0]!, parts }
			return { reason: decidedSuccesses.size > 1 ? `the decision tables decide different success outcomes (${[...decidedSuccesses].map(outcomeKey).join(', ')})` : `${opKey} has several success outcomes, and no decision table decides one for this row`, parts }
		}
		/** 結果欄預期的結果（存結果 ID）。 */
		const outcomeColumn = [...columns].find(([, entry]) => entry.field === 'expects' && entry.info.kind === 'outcome')?.[0]
		const expectedOutcome = outcomeColumn === undefined ? undefined : row.expect[outcomeColumn]
		/** 一筆 `effect` 對這一列的結果（每一列每一筆算一次）：輸入是操作前的值（路徑走完那一刻）。 */
		const effectResults = new Map<RuleEffect, Promise<EffectApplication>>()
		const applyEffect = (rule: string, effect: RuleEffect): Promise<EffectApplication> => {
			let found = effectResults.get(effect)
			if (!found) {
				effectResults.set(effect, found = applyPrepared(effectOf(effect), [rule]))
				provisional?.push(() => effectResults.delete(effect))
			}
			return found
		}
		/** 編譯好的 `effect` 套在這一列上。`others` 是另外給了值就要一起看的名詞（{@link prepareEffect} 的 `given`）。 */
		const applyPrepared = async (ready: PreparedEffect, rules: readonly string[], others: readonly string[] = []): Promise<EffectApplication> => {
			if (!ready.ok) return { status: 'failed', message: ready.reason, ...(ready.incomplete ? { incomplete: true as const } : {}) }
			const given: Record<string, unknown> = {}
			for (const noun of ready.nouns) {
				const value = await nounInput(noun, finalCount)
				// `ready.nouns` 只有 `effect` 讀的名詞（`set` 只寫、沒讀的名詞不用給原值）；沒給值的由 bedrock 回報缺的輸入。
				if ('value' in value) given[noun] = value.value
				else if ('failed' in value) return { status: 'failed', message: value.failed, ...(value.incomplete ? { incomplete: true as const } : {}) }
			}
			for (const output of ready.outputs) {
				const value = await outputInput(output, finalCount)
				const type = worldOutputs(world).get(output)?.type
				if ('stored' in value) given[output] = type ? storedToSchemaValue(value.stored, type, world.universe) : value.stored
				else if ('missing' in value) return { status: 'missing', nouns: value.missing }
				else return { status: 'failed', message: value.failed, ...(value.incomplete ? { incomplete: true as const } : {}) }
			}
			for (const variable of ready.states.values()) {
				const value = rowStates.get(stateKey(variable.lifecycleId, variable.member)) ?? snapshotState(variable.lifecycleId, variable.member, finalCount)
				if (value !== undefined) given[variable.input] = value
			}
			for (const noun of others) {
				const value = await nounInput(noun, finalCount)
				if ('value' in value) given[noun] = value.value
			}
			if (counted()) for (const rule of rules) reachedRules.add(rule)
			budget.remaining -= EVALUATION_COST
			const applied = ready.apply(given)
			// 每個名詞的值都算了，它們讀到的定義和門檻都命中；算不算斷言看有沒有預期值經過那個名詞（`afterReads`）。
			if (applied.status === 'applied' && applied.trace) for (const noun of [...applied.trace.reads.keys(), HOLDS] as const) for (const key of effectReadKeys(applied, noun)) hits.add(key)
			return applied
		}
		/** 每個名詞的 after 經過的 `effect`（主張目標的 key）。 */
		const afterEffects = new Map<string, string[]>()
		/** 每個名詞的 after 由 `effect` 算出來時，實際讀到的定義和算到的門檻（主張目標的 key；D476 (A)）。 */
		const afterReads = new Map<string, readonly string[]>()
		const noteAfterReads = (nounId: string, applied: EffectApplication, read: string | typeof HOLDS = nounId) => {
			// 讀到決策表的輸出時，那張表決定結果的分支和欄也在計算路上。
			const tables = effectReads(applied, read).outputs.flatMap(output => throughInput(output, finalCount).passed)
			afterReads.set(nounId, [...new Set([...afterReads.get(nounId) ?? [], ...effectReadKeys(applied, read), ...tables])])
		}
		/** 操作後的值求不出來的名詞。 */
		const afterUnfinished = new Set<string>()
		/** 一個名詞的 after 沒有算完時可能經過的：算它的每一筆 `effect`、它們可能讀到的定義，和沒有做完的決策表。 */
		const attemptedAfter = (nounId: string): readonly string[] => {
			if (!afterUnfinished.has(nounId)) return []
			const keys = afterEffects.get(nounId) ?? []
			const effects = [...effectsOf.values()].flat().filter(item => keys.includes(exampleTargetKey.effect(item.rule, item.effect.index)))
			return [...keys, ...effects.flatMap(item => [...effectClosureKeys(item.effect), ...effectOutputs(item.effect).flatMap(id => throughInput({ kind: 'output', id }, finalCount).attempted)])]
		}
		/**
		 * 算每個名詞的 after 時讀到的定義和算到的比較。確定有人讀到那個名詞的值（after 欄、用操作後的值求的定義、決策表的欄）才和直接求值的公式算到的一樣算進邊界覆蓋（11 §6，D328；{@link countAfterComparisons}），
		 * 不看預期值符不符、算出的值有沒有超出範圍。同一筆 `effect` 裡別的名詞讀到的不算；讀到的公式的值不記，和一般公式讀到別的公式相同。
		 */
		const afterComparisons = new Map<string, Pick<ReturnType<typeof effectReads>, 'definitions' | 'nouns' | 'comparisons'>[]>()
		const noteAfterComparisons = (nounId: string, applied: EffectApplication, read: string | typeof HOLDS = nounId) => {
			if (collect) afterComparisons.set(nounId, [...afterComparisons.get(nounId) ?? [], effectReads(applied, read)])
		}
		/** 讀到了一個名詞操作後的值：它的比較算進這一列，一列算一次。不算數的求值讀到時不算（只為結果目標合成時不會讀操作後的值）。 */
		const countAfterComparisons = (nounId: string) => {
			if (!counted()) return
			for (const read of afterComparisons.get(nounId) ?? []) {
				// `effect` 的紀錄分不出是哪個定義讀的：讀到的名詞算給它讀到的每個定義；讀的是操作前的值。
				for (const definition of read.definitions) {
					noteRead(definition, read.nouns, noun => inputs.get(noun))
					effectDefinitions.add(definition)
				}
				comparisons.push(...read.comparisons)
			}
			afterComparisons.delete(nounId)
		}
		const afterValues = new Map<string, Promise<InputValue>>()
		/** 一個名詞在受測的操作之後的值（D464 (1)，照名詞的 JSON Schema 寫）：跟著算出的結果。 */
		const afterInput = (nounId: string): Promise<InputValue> => {
			let found = afterValues.get(nounId)
			if (!found) afterValues.set(nounId, found = computeAfter(nounId).then((value) => {
				if (!('value' in value)) afterUnfinished.add(nounId)
				return value
			}))
			provisional?.push(() => {
				afterValues.delete(nounId)
				afterComparisons.delete(nounId)
			})
			return found
		}
		/** 操作前的值（例子列的輸入欄）。 */
		const beforeValue = (nounId: string): InputValue => {
			const value = inputs.get(nounId)
			if (value === null && picked.has(nounId) && !mayLack(world.noun(nounId)?.type)) return { failed: `this row gives null for ${world.keyOf(nounId) ?? nounId}, which ${opKey} picks, so it has no value` }
			return value === undefined ? { missing: [nounId] } : { value }
		}
		/** after 的值看是哪個結果：求不出是哪個結果的原因，求得出時沒有。 */
		const outcomeUnknown = (outcome: OutcomeResult, shown: string): Extract<InputValue, { failed: string }> | undefined => {
			// 預期的是要建立的主體已經有了的結果（17 §8.5）：模型不知道會是哪一個，after 跟著不可驗（D455 (3)）。
			const elsewhere = undecidable(expectedOutcome, outcome)
			if (elsewhere) return { failed: `the row expects the outcome ${outcomeKey(expectedOutcome)}, ${elsewhere}, so the model cannot compute the value of ${shown} after it`, unverifiable: true }
			if (outcome.id === undefined) return { failed: `the outcome of ${opKey} cannot be computed (${outcome.reason}), so the value of ${shown} after it is unknown`, ...(outcome.incomplete ? { incomplete: true as const } : {}), ...(outcome.unverifiable ? { unverifiable: true as const } : {}) }
			return undefined
		}
		/** 受測的操作會回傳的名詞，在這一列算出的結果之後有沒有值；求不出是哪個結果時是原因。 */
		const returnedAfter = async (nounId: string): Promise<'returned' | 'absent' | Extract<InputValue, { failed: string }>> => {
			const outcome = await actualOutcome()
			return outcomeUnknown(outcome, world.keyOf(nounId) ?? nounId) ?? (outcomeReturns(outcomes.find(item => item.id === outcome.id)!, nounId) ? 'returned' : 'absent')
		}
		const notReturned = async (nounId: string): Promise<string> => `the outcome ${outcomeKey((await actualOutcome()).id)} does not return ${world.keyOf(nounId) ?? nounId}, so it has no value after it`
		const computeAfter = async (nounId: string): Promise<InputValue> => {
			const shown = world.keyOf(nounId) ?? nounId
			// 結果的內容形狀不對（手改 Git，A 級已經報了）：改了、回傳了什麼都不知道，不能當成維持原值而報不符。
			const repaired = outcomes.find(outcomeRepaired)
			if (repaired) return { failed: `the content of the outcome ${repaired.key} is not valid (validate reports it), so the value of ${shown} after the operation is not known` }
			// 沒有任何結果的 `changes` 列它、也不是回傳的：不管是哪個結果都維持操作前的值（D463 (1)），不用先求出結果。
			if (!returned.has(nounId) && !outcomes.some(item => item.changes.includes(nounId))) return beforeValue(nounId)
			const outcome = await actualOutcome()
			const unknown = outcomeUnknown(outcome, shown)
			if (unknown) return unknown
			const record = outcomes.find(item => item.id === outcome.id)!
			// 回傳的名詞操作前沒有值：這個結果沒有回傳它時是「沒有」。
			if (returned.has(nounId) && !outcomeReturns(record, nounId)) return { value: null }
			// `changes` 沒列的名詞維持操作前的值（D463 (1)）。
			if (!returned.has(nounId) && !record.changes.includes(nounId)) return beforeValue(nounId)
			const effects = (effectsOf.get(record.id) ?? []).filter(item => Object.hasOwn(item.effect.set, nounId))
			// 列了但沒有 `effect`：已表達、模型不可驗（D455 (3)、D464 (1)），不拿操作前的值或手填的值頂替。
			if (effects.length === 0) return { failed: `the outcome ${record.key} lists ${shown} in its ${returned.has(nounId) ? 'returns' : 'changes'}, and no effect computes it`, unverifiable: true }
			const noun = world.noun(nounId)
			let found: { value: unknown } | undefined
			/** list 名詞已經有 `effect` 給值的欄位（key）：以欄位為單位合併（D495 (2)）。 */
			let given: Set<string> | undefined
			const keys = effects.map(item => exampleTargetKey.effect(item.rule, item.effect.index))
			afterEffects.set(nounId, keys)
			if (resizing.has(record.id)) return afterTogether(nounId, record, effects)
			for (const item of effects) {
				let applied = await applyEffect(item.rule, item.effect)
				let name = `the effect at ${item.effect.path} of the Rule ${item.rule}`
				// 單獨算不合 `onlyIf` 時，看和別的 `effect` 合起來的那一筆（D509）；每一個單獨都合，合起來也一定合。之後仍以欄位為單位合併（D495 (2)）。
				const joint = applied.status === 'failed' || applied.status === 'discarded' ? jointOf(item.effect) : undefined
				if (joint && joint.with.length > 0 && (applied.status === 'failed' || applied.status === 'discarded')) {
					const together = await applyEffect(item.rule, joint.effect)
					// 合起來還是同一個問題，就是這一個自己的。
					if (!('message' in together) || together.message !== applied.message)
						name = `the map that ${name} makes together with ${joint.with.map(effect => `the effect at ${effect.path} of the Rule ${effects.find(other => other.effect === effect)?.rule}`).join(' and ')}`
					applied = together
				}
				noteAfterComparisons(nounId, applied)
				if (applied.status === 'missing') return { missing: applied.nouns }
				if (applied.status === 'failed') return { failed: `${name} cannot be computed (${applied.message})`, ...(applied.incomplete ? { incomplete: true as const } : {}) }
				if (applied.status === 'discarded') return { failed: `${name} computes a value of ${shown} outside its declared range or referential integrity (${applied.message})`, outOfRange: true }
				if (collect) {
					hits.add(exampleTargetKey.effect(item.rule, item.effect.index))
					noteAfterReads(nounId, applied)
				}
				const value = applied.values.get(nounId)
				if (noun?.type?.type === 'list') {
					// list 名詞以欄位為單位（D495 (2)）：只比兩個 `effect` 都改的欄位，每個欄位取改它的 `effect` 算出的值，沒有 `effect` 改的欄位照抄。
					const fields = effectListFields(item.effect.set[nounId], noun.type)
					if (!found || !given) {
						found = { value }
						given = new Set(fields)
						continue
					}
					const shared = new Set([...fields].filter(field => given!.has(field)))
					if (shared.size > 0 && !sameSchemaValue(world, noun.type, found.value, value, shared)) return { failed: `two effects of the outcome ${record.key} compute different values for ${shown} in the field${shared.size === 1 ? '' : 's'} ${[...shared].join(', ')} (${shownValue(found.value)} and ${shownValue(value)})`, conflict: true }
					found = { value: mergeListFields(found.value, value, [...fields].filter(field => !given!.has(field))) }
					for (const field of fields) given.add(field)
					continue
				}
				if (found && noun?.type && schemaValueRelation(world, noun.type, found.value, value) === 'different') return { failed: `two effects of the outcome ${record.key} compute different values for ${shown} (${shownValue(found.value)} and ${shownValue(value)})`, conflict: true }
				found ??= { value }
			}
			return found!
		}
		/** {@link computeAfter}，結果有 `effect` 用 `edit` 或整份換掉改清單時（設計 docs/rfc/research/logic-extension.md §4.2）。 */
		const afterTogether = async (nounId: string, record: StoredOutcome, effects: readonly Readonly<{ rule: string; effect: RuleEffect }>[]): Promise<InputValue> => {
			const shown = world.keyOf(nounId) ?? nounId
			const type = world.noun(nounId)?.type
			const at = (item: Readonly<{ rule: string; effect: RuleEffect }>) => `the effect at ${item.effect.path} of the Rule ${item.rule}`
			const rules = effects.map(item => item.rule)
			const failure = (applied: Exclude<EffectApplication, { status: 'applied' | 'discarded' }>, name: string): InputValue => applied.status === 'missing' ? { missing: applied.nouns } : { failed: `${name} cannot be computed (${applied.message})`, ...(applied.incomplete ? { incomplete: true as const } : {}) }
			const merged = mergedEntry(record.id, nounId)
			if ('reason' in merged) return { failed: `the effects of the outcome ${record.key} on ${shown} cannot be put together: ${merged.reason}` }
			// 兩個 `effect` 一不一致，和模型上的比對（`operation-conclusions.ts`）用同一個條件。
			for (const [position, left] of effects.entries()) {
				for (const [offset, right] of effects.slice(position + 1).entries()) {
					const pair = type && pairHolds(world, type, nounId, left.effect.set[nounId], right.effect.set[nounId], effects.map(item => item.effect.set[nounId]))
					if (!pair) continue
					const names = `${at(left)} and ${at(right)}`
					if ('reason' in pair) return { failed: `${names} cannot be compared on ${shown}: ${pair.reason}` }
					const compared = await applyPrepared(madeEffect(`pair ${record.id} ${nounId} ${position} ${offset}`, record.id, {}, { holds: pair.holds }), [left.rule, right.rule])
					// 合成的那一份裡，兩筆都改的只留第一筆的算法：另一筆讀到的從比對來，兩筆才都算到（D476 (A)）。
					noteAfterComparisons(nounId, compared, HOLDS)
					if (collect) noteAfterReads(nounId, compared, HOLDS)
					if (compared.status !== 'applied') return compared.status === 'discarded' ? { failed: `${names} cannot be compared on ${shown} (${compared.message})` } : failure(compared, `the comparison of ${names}`)
					if (!compared.holds) return { failed: `two effects of the outcome ${record.key} do not agree on ${shown}: ${names} ${type.type === 'list' ? 'give the same item different values, or one removes an item the other changes' : 'compute different values'}`, conflict: true }
				}
			}
			const { known, unknown } = connected(record.id, nounId)
			for (const item of effectsOf.get(record.id) ?? []) if (known.some(id => Object.hasOwn(item.effect.set, id))) used?.effects.add(item.effect)
			/**
			 * 這一列給了值、和這些清單有 ref 的名詞，要一起看指不指得到：指到它們的（這個結果不改的；改了卻不知道怎麼改的，操作後還有沒有指到不知道，不看），和它們指到的（改了卻不知道怎麼改的也
			 * 給操作前的值，指不到時不下結論，見下面的 `unknown`）。
			 */
			const linked = (nouns: readonly string[]) => {
				const targets = new Set(nouns.flatMap(id => refReferences(world.noun(id)?.type).map(reference => reference.target)))
				return [...inputs.keys()].filter(id => !nouns.includes(id) && !returned.has(id) && graph.computed(id) === undefined
					&& (targets.has(id) || (!record.changes.includes(id) && refReferences(world.noun(id)?.type).some(reference => nouns.includes(reference.target)))))
			}
			const together = async (nouns: readonly string[]): Promise<EffectApplication> => {
				const others = linked(nouns)
				const set = Object.fromEntries(nouns.map(id => [id, (mergedEntry(record.id, id) as Readonly<{ entry: unknown }>).entry]))
				return applyPrepared(madeEffect(`set ${record.id} ${nouns.join(' ')} given ${others.join(' ')}`, record.id, set, { given: others, sourceOnly: callOnly(world, operation!, effectsOf.get(record.id) ?? []) }), rules, others)
			}
			let applied = await together(known)
			let left = unknown
			// 相連的別的名詞算不出來時，這個名詞自己的值照樣算。
			if (applied.status !== 'applied' && applied.status !== 'discarded' && known.length > 1) {
				applied = await together([nounId])
				left = [...unknown, ...known.slice(1)]
			}
			noteAfterComparisons(nounId, applied)
			const name = effects.length === 1 ? at(effects[0]!) : `the effects of the outcome ${record.key} together (${effects.map(at).join(', ')})`
			if (applied.status === 'discarded') {
				if (applied.dangling && left.length > 0) return { failed: `whether every ref still points to an item after the outcome ${record.key} is not known, because the value of ${left.map(id => world.keyOf(id) ?? id).join(', ')} after it cannot be computed (${applied.message})`, unverifiable: true }
				return { failed: `${name} computes a value of ${shown} outside its declared range or referential integrity (${applied.message})`, outOfRange: true }
			}
			if (applied.status !== 'applied') return failure(applied, name)
			if (collect) {
				for (const item of effects) hits.add(exampleTargetKey.effect(item.rule, item.effect.index))
				noteAfterReads(nounId, applied)
			}
			return { value: applied.values.get(nounId) }
		}
		/** 一張表對這一列（`step` 是 `eventPath` 那份 Lifecycle 的步數）。同一列、同一個時刻的同一張表只 match 一次。 */
		const decisions = new Map<string, Promise<TableOutcome>>()
		const decide = (table: WorldDecisionTable, step: number): Promise<TableOutcome> => {
			const moment = tableMoment(table, step)
			const key = `${table.id}\u0000${moment}`
			if (deciding.has(key)) return Promise.resolve({ status: 'failed', reason: `the decision table ${table.key} depends on itself (a dependency cycle; validate reports it, D468)` })
			let found = decisions.get(key)
			if (!found) {
				deciding.add(key)
				decisions.set(key, found = match(table, moment).finally(() => deciding.delete(key)))
				provisional?.push(() => decisions.delete(key))
			}
			return found
		}
		/**
		 * match 經過的主張目標（D455 第 (1) 點，只在收集時）：決定結果的分支和每一欄的值的計算；沒有做完（缺輸入、求不出）時，不知道會落在哪個分支，算表的
		 * 每個分支和沒有求值的欄的定義。缺口、落在不可能的組合時確定沒有分支決定，不算分支。
		 */
		const match = async (table: WorldDecisionTable, moment: number): Promise<TableOutcome> => {
			/** 任取一個值、沒有真的讀的欄。 */
			const unread = new Set<string>()
			const outcome = await matchRaw(table, moment, unread)
			if (!collect) return outcome
			const unfinished = outcome.status === 'missing' || outcome.status === 'failed'
			const direct = new Set<string>()
			const upstream = new Set<string>()
			const attempted = new Set<string>()
			for (const column of (await compiled(table)).compiled?.columns ?? []) {
				if (column.kind === 'lifecycle' || column.kind === 'operation' || unread.has(column.id)) continue
				// 表的欄是上游：不符時無法判斷是欄的計算錯還是表錯（owner 2026-12-19 確認）。
				const computed = column.kind === 'noun' ? graph.computed(column.target) : undefined
				const definition = column.kind === 'noun' ? (computed && computed.kind !== 'output' ? computed.target : undefined) : column.kind === 'output' ? undefined : column.target
				if (definition !== undefined) {
					const trace = traceOf(definition, NO_DEFINITIONS, moment)
					for (const key of trace.upstream) upstream.add(key)
					if (unfinished) for (const key of trace.attempted) attempted.add(key)
					continue
				}
				const { passed, attempted: possible } = throughInput(column.kind === 'output' ? { kind: 'output', id: column.target } : computed ? { kind: 'output', id: computed.target } : { kind: 'noun', id: column.target }, moment)
				for (const key of passed) upstream.add(key)
				if (unfinished) for (const key of possible) attempted.add(key)
			}
			if (outcome.status === 'decided' || outcome.status === 'contradiction') for (const branch of outcome.deciding) direct.add(exampleTargetKey.branch(table.id, branch))
			else if (unfinished) attempted.add(exampleTargetKey.table(table.id))
			for (const key of direct) hits.add(key)
			const targets = { direct: [...direct], upstream: [...upstream], attempted: [...attempted] }
			tableTargets.set(`${table.id}\u0000${moment}`, targets)
			return { ...outcome, targets }
		}
		/** 決策表的一欄在這一列、這個時刻的值（`value` 是讀到的寫法，`literal` 是 match 的寫法），或沒有值的原因。 */
		const columnInput = async (ready: CompiledDecisionTable, column: CompiledDecisionTable['columns'][number], moment: number): Promise<Readonly<{ value: unknown; literal: unknown } | { missing: string } | { failed: Extract<TableOutcome, { status: 'failed' }> }>> => {
			let value: unknown
			if (column.kind === 'noun' || column.kind === 'output') {
				// 由定義算出的名詞照它的定義算，另一張表的輸出照那張表決定（D468；每張表各自檢查）。
				const computed = column.kind === 'noun' ? await nounInput(column.target, moment) : await outputInput(column.target, moment)
				if (moment === AFTER && column.kind === 'noun') countAfterComparisons(column.target)
				if ('failed' in computed) return { failed: { status: 'failed', reason: `the column ${column.display}: ${computed.failed}`, ...(computed.incomplete ? { incomplete: true as const } : {}), ...(computed.unverifiable ? { unverifiable: true as const } : {}) } }
				if ('missing' in computed) {
					return { missing: column.kind === 'noun' && !graph.computed(column.target) ? column.display : `${column.display} (needs ${nounNames(computed.missing)})` }
				}
				value = 'stored' in computed ? computed.stored : computed.value
			}
			// 操作欄（D489 (2)）：值是受測的操作（D464 (1)）；沒有受測的操作、或不是這張表決定的操作時，算這一列沒給。
			else if (column.kind === 'operation') value = operation !== undefined && column.type.type === 'enum' && column.type.values.some(item => item.id === operation) ? operation : undefined
			else if (column.kind === 'lifecycle') {
				const member = (ready.table.inputs.find(input => input.id === column.id)?.source as Readonly<{ member?: readonly string[] }> | undefined)?.member
				// 操作之後（D493 (1)(3)）：受測的操作觸發的 Lifecycle 讀操作後的快照。
				const after = moment === AFTER ? await afterState(column.target, member) : 'unchanged'
				if (after !== 'unchanged' && 'failed' in after) return { failed: { status: 'failed', reason: `the column ${column.display}: ${after.failed}`, ...(after.incomplete ? { incomplete: true as const } : {}), ...(after.unverifiable ? { unverifiable: true as const } : {}) } }
				if (after !== 'unchanged') value = after.state
				else if (eventPath && column.target === eventPath.lifecycleId) value = snapshotAt(moment)?.find(state => sameMember(state.member, member))?.state
				else value = rowStates.get(stateKey(column.target, member))
			}
			else {
				const result = await evaluate(column.target, moment)
				if (result.value?.status === 'failed') {
					if (result.value.code === 'RESULT_OUT_OF_RANGE') return { failed: { status: 'failed', reason: result.value.message, outOfRange: { definition: result.value.definition ?? column.target, message: result.value.message } } }
					return { failed: { status: 'failed', reason: `the ${column.kind} ${column.display} that the column reads fails (${result.value.code}: ${result.value.message})`, ...(result.value.code === 'EVALUATION_LIMIT' ? { incomplete: true as const } : {}) } }
				}
				if (result.failed !== undefined) return { failed: { status: 'failed', reason: `the ${column.kind} ${column.display} that the column reads ${result.failed}`, ...(result.incomplete ? { incomplete: true as const } : {}), ...(result.unverifiable ? { unverifiable: true as const } : {}) } }
				if (result.missing) return { missing: `${column.display} (needs ${nounNames(result.missing)})` }
				value = result.value?.status === 'value' ? result.value.value : undefined
			}
			if (value === undefined) return { missing: column.kind === 'lifecycle' ? `${column.display} (a state: the row has no state column for it${eventPath && column.target === eventPath.lifecycleId ? ', and the eventPath was not walked' : ''})` : column.display }
			const raw = value
			if (column.type.type === 'enum' && typeof value === 'string' && !isUuidV7(value)) value = column.type.values.find(item => item.value === value)?.id ?? value
			return { value: raw, literal: literalFor(column.type, value as StoredInput | null) ?? { type: column.type.type === 'states' ? 'enum' : column.type.type, value } }
		}
		/**
		 * 這一列確定不在一張表宣告不可能的組合裡（{@link RowsSelecting}）。表沒有決定（例如少給了一欄）時只看宣告寫到的欄：那些欄都要有值，其他欄是什麼都不影響。
		 */
		const outsideDeclared = async (table: WorldDecisionTable): Promise<boolean> => {
			const declared = table.table.infeasible
			if (declared === undefined || (Array.isArray(declared) && declared.length === 0)) return true
			const { compiled: ready } = await compiled(table)
			if (!ready) return false
			const read = new Set((ready.table.infeasible ?? []).flatMap(item => Object.keys(item.when)))
			// 受測的操作回傳的名詞操作前沒有值：match 任取一個，看不出在不在組合裡。
			if (operation === undefined || [...returnedColumnsOfOthers(world, table, operation, returned)].some(id => read.has(id))) return false
			const decided = await decide(table, finalCount)
			if (decided.status !== 'missing' && decided.status !== 'failed') return decided.status !== 'infeasible'
			const literals: Record<string, unknown> = {}
			for (const column of ready.columns) {
				const input = read.has(column.id) ? await columnInput(ready, column, finalCount) : { literal: anyLiteral(column.type) }
				if (!('literal' in input)) return false
				literals[compiledName(column.id)] = input.literal
			}
			return matchDecisionTable(ready.handle, literals as never).success
		}
		const matchRaw = async (table: WorldDecisionTable, moment: number, unread: Set<string>): Promise<TableOutcome> => {
			const check = await compiled(table)
			if (!check.compiled) {
				const reason = uncompiledReason(check.findings)
				return { status: 'failed', reason: `the decision table ${table.key} cannot be evaluated (${reason.message})`, ...(reason.code === 'decision_table.check_incomplete' ? { incomplete: true as const } : {}) }
			}
			const literals: Record<string, unknown> = {}
			const rawValues = new Map<string, unknown>()
			const missing: string[] = []
			// 受測的操作回傳的名詞操作前沒有值，也不能當輸入欄。適用這個操作的列都不看讀它的欄時，那一欄是什麼值都不影響決定：任取一個（bedrock 每一欄都要有值），不算缺輸入。
			const unaffecting = operation === undefined ? undefined : returnedColumnsOfOthers(world, table, operation, returned)
			for (const column of check.compiled.columns) {
				if (unaffecting?.has(column.id)) {
					unread.add(column.id)
					literals[compiledName(column.id)] = anyLiteral(column.type)
					continue
				}
				const input = await columnInput(check.compiled, column, moment)
				if ('failed' in input) return input.failed
				if ('missing' in input) {
					missing.push(input.missing)
					continue
				}
				rawValues.set(column.id, input.value)
				literals[compiledName(column.id)] = input.literal
			}
			if (missing.length > 0) return { status: 'missing', reason: `the decision table ${table.key} reads ${missing.join(', ')}, which this row does not give`, inputs: missing }
			if (collect && counted() && !tableValues.has(table.id)) tableValues.set(table.id, rawValues)
			if (counted()) reachedRules.add(table.rule)
			;(targetsOnly ? outcomeTargetBudget : budget).remaining -= EVALUATION_COST
			const matched = matchDecisionTable(check.compiled.handle, literals as never)
			if (!matched.success) {
				const infeasible = matched.diagnostics.flatMap(item => Array.isArray(item.details?.infeasible) ? item.details.infeasible as string[] : [])
				if (infeasible.length > 0) return { status: 'infeasible', combinations: infeasible }
				return { status: 'failed', reason: `the decision table ${table.key} refuses the values (${matched.diagnostics.map(item => compiledNamesToIds(item.message)).join('; ')})` }
			}
			const deciding = matched.deciding.map(idOf)
			if (matched.status !== 'decided') return matched.status === 'gap' ? { status: 'gap' } : { status: 'contradiction', deciding }
			return { status: 'decided', deciding, outputs: new Map(Object.entries(matched.outputs).map(([name, literal]) => [idOf(name), storedValue(literal as Readonly<{ type: string; value: string | boolean }>)])), ...(collect ? { raw: { inputs: literals, outputs: matched.outputs as Readonly<Record<string, unknown>> } } : {}) }
		}
		/** 決策表沒有決定時的回報（預期欄和路徑上的 guard 共用）。 */
		const undecided = (outcome: Exclude<TableOutcome, { status: 'decided' }>, table: WorldDecisionTable, path: string, what: string, extra: Partial<ExampleFindingDetail>) => {
			switch (outcome.status) {
				case 'gap': return report('unfinished', 'example.decision_gap', path, `No rule of the decision table ${table.key} handles this row's combination, so ${what} has no answer (D312 point 5).`, extra)
				case 'infeasible':
					if (infeasibleTables.has(table.id)) {
						// 同一列同一張表只報一次（D380）：第二個預期欄、路徑上的第二個 guard 的結果照樣標成落在不可能的組合。
						mark('example.infeasible', extra)
						return
					}
					infeasibleTables.add(table.id)
					return report('knownContradiction', 'example.infeasible', path, `This row falls in a combination the decision table ${table.key} declares infeasible (${outcome.combinations.map(name => infeasibleAt(table, name)).join(', ')}), so the example and the declaration conflict: an infeasible combination is outside the table's domain, not a gap (D371, D379).`, { ...extra, table: table.id })
				case 'contradiction': return report('unfinished', 'example.not_evaluable', path, `The rules of the decision table ${table.key} that match this row disagree (the table's contradiction is reported on the table), so ${what} has no single answer.`, extra)
				case 'missing': return report('unfinished', 'example.not_evaluable', path, `${what} cannot be computed: ${outcome.reason}.`, extra)
				case 'failed':
					if (outcome.unverifiable) return report('unfinished', 'example.model_unverifiable', path, `${what} is expressed, not verified by the model: ${outcome.reason} (D455, D464).`, extra)
					if (outcome.outOfRange) return report('knownContradiction', 'formula.result_out_of_range', path, `With this row's inputs, all within their declared ranges, ${outcome.outOfRange.definition} computes a result outside its declared range (${outcome.outOfRange.message}) (D314).`, { ...extra, definition: outcome.outOfRange.definition })
					return report(outcome.incomplete ? 'checkIncomplete' : 'unfinished', outcome.incomplete ? 'example.evaluation_incomplete' : 'example.not_evaluable', path, `${what} cannot be computed: ${outcome.reason}.`, extra)
			}
		}

		/** 這一列的輸入確定是主張問「選不選得到 `id`」時的合法輸入（{@link RowsSelecting}）；已經算出 `id` 時才問。 */
		const legalInput = async (id: string): Promise<boolean> => {
			const walked = new Set([...stateColumns.values()].map(columnId => columns.get(columnId)!.info.target))
			if (eventPath) walked.add(eventPath.lifecycleId)
			for (const lifecycleId of walked) {
				const before = beforeRows(lifecycleId, false)
				if ('reason' in before || before.rows.length === 0) return false
			}
			// 主張讀到的來源：給 `id`、給換成它的結果，或給排在它們前面的失敗。讀到的每張表，宣告的組合都不會發生。
			const starts = outcomes.filter(start => start.source !== 'environment' && leadsTo(tested!, start.id, id))
			const asked = (given: string) => {
				const outcome = outcomes.find(item => item.id === given)
				return !outcome || starts.some(start => start.kind === 'success' || (outcome.kind === 'failure' && outcomeOrder.get(given)! <= outcomeOrder.get(start.id)!))
			}
			const references: ExpressionReference[] = []
			for (const entry of contributors) {
				const output = outcomeOutputsOf(entry.data.decisionTable)[0]
				if (output === undefined) {
					for (const anchor of entry.anchors) if (anchor.outcome !== undefined && anchor.predicate !== undefined && asked(anchor.outcome)) references.push({ path: '', kind: 'predicate', target: anchor.predicate, definition: entry.rule })
					continue
				}
				const table = world.decisionTableOf(entry.rule)
				const ready = table && (await compiled(table)).compiled
				if (!ready || !await outsideDeclared(table)) return false
				const all = tableGives(entry, table, output).some(asked)
				references.push(...columnReferences(ready.columns.filter(column => all || (ready.table.infeasible ?? []).some(item => Object.hasOwn(item.when, column.id))), entry.rule))
			}
			const reads = outputsRead(world, references)
			if ('reason' in reads) return false
			for (const table of new Set([...reads.outputs].map(output => worldOutputs(world).get(output)?.table))) if (!table || !await outsideDeclared(table)) return false
			return true
		}
		type ShownExpect = { actual?: ExampleCellValue; status: ExampleResultStatus; code?: string }
		/**
		 * 結果欄（D464 (1)）：預期的結果和模型合成的結果比對。主張目標：預期或算出的結果的錨點（預期成功時是全部錨點）是直接的，其他錨點是上游；
		 * 由環境決定的結果不是合成出來的，沒有錨點靠它（D578 (3)）。
		 */
		const checkOutcome = async (columnId: string, expected: unknown, at: string, shown: ShownExpect) => {
			const extra: Partial<ExampleFindingDetail> = { column: columnId, layer: 'operation', ...(operation === undefined ? {} : { operation }) }
			const result = await actualOutcome()
			if (collect && !result.given) {
				const direct: string[] = []
				const upstream: string[] = []
				const attempted: string[] = []
				const expectedRecord = outcomes.find(item => item.id === expected)
				for (const part of result.parts) {
					if (part.table) {
						direct.push(...part.table.direct)
						upstream.push(...part.table.upstream)
						attempted.push(...part.table.attempted)
						continue
					}
					const isDirect = expectedRecord?.kind === 'success' || part.outcome === expected || part.outcome === result.id
					const trace = part.predicate === undefined ? undefined : traceOf(part.predicate, isDirect ? new Set([part.predicate]) : NO_DEFINITIONS, finalCount)
					;(isDirect ? direct : upstream).push(part.key)
					if (part.state === 'unknown') attempted.push(part.key, ...trace?.attempted ?? [])
					if (trace) {
						direct.push(...trace.direct)
						upstream.push(...trace.upstream)
					}
				}
				pendingChecks.push({ shown, direct, upstream, attempted })
			}
			const elsewhere = undecidable(expected, result)
			if (elsewhere) {
				report('unfinished', 'example.model_unverifiable', at, `outcome: the row expects ${outcomeKey(expected)}, ${elsewhere}, so the model cannot compute it: the expected outcome is expressed, not verified by the model (D455, D464, D489, D557).`, { ...extra, outcome: expected as string })
				return
			}
			if (result.id === undefined) {
				if (result.unverifiable) return report('unfinished', 'example.model_unverifiable', at, `outcome: ${result.reason}, so the row's outcome is expressed, not verified by the model (D455, D489).`, extra)
				report(result.incomplete ? 'checkIncomplete' : 'unfinished', result.incomplete ? 'example.evaluation_incomplete' : 'example.not_evaluable', at, `The outcome of ${opKey} cannot be computed for this row: ${result.reason} (D463, D464).`, extra)
				return
			}
			if (result.given && result.id === expected) {
				shown.status = 'notCompared'
				return
			}
			shown.actual = outcomeKey(result.id)
			if (result.given) {
				report('knownContradiction', 'example.mismatch', at, `outcome: the row says the outside system gives ${outcomeKey(expected)} (source: "environment"), but an event that ${outcomeKey(expected)} triggers is unavailable from the state of this row, so the outcome becomes ${outcomeKey(result.id)} (whenUnavailable, D493, D578).`, { ...extra, outcome: result.id })
				return
			}
			const via = result.replaced && result.replaced.length > 0 ? `, after ${result.replaced.map(outcomeKey).join(' and ')} ${result.replaced.length === 1 ? 'is' : 'are'} replaced because ${result.replaced.length === 1 ? 'its' : 'their'} triggered event is unavailable (whenUnavailable, D493)` : ''
			if (expected !== result.id)
				report('knownContradiction', 'example.mismatch', at, `outcome: the row expects ${outcomeKey(expected)}, and the Rules anchored on ${opKey} give ${outcomeKey(result.id)} for this row${via} (D463, D464).`, { ...extra, outcome: result.id })
		}
		/** 已經報過超出範圍的 `effect`（同一列同一筆只報一次）。 */
		const outOfRangeEffects = new Set<string>()
		/** 已經報過兩筆 `effect` 算得不同的名詞（同一列只報一次）。 */
		const conflictEffects = new Set<string>()
		/** 兩筆 `effect` 對同一個名詞算得不同（D464 (2) 的已知矛盾，結構檢查在建模擴充第 7 步）：同一列同一組 `effect` 只報一次，其他讀到它的格子只標狀態。 */
		const reportConflict = (effects: string, at: string, failed: string, extra: Partial<ExampleFindingDetail>) => {
			if (conflictEffects.has(effects)) return mark('example.effect_conflict', extra)
			conflictEffects.add(effects)
			report('knownContradiction', 'example.effect_conflict', at, `With this row's values before ${opKey}, ${failed}, so the model contradicts itself about the value after it (D464).`, extra)
		}
		/** after 欄（D464 (1)）：預期的值和模型算的操作後的值比對。主張目標：算它的 `effect` 是直接的，結果的合成是上游。 */
		const checkAfter = async (columnId: string, info: ExampleColumnInfo, expected: unknown, at: string, shown: ShownExpect) => {
			const extra: Partial<ExampleFindingDetail> = { column: columnId, layer: 'operation', ...(operation === undefined ? {} : { operation }) }
			const type = world.noun(info.target)!.type!
			const value = await afterInput(info.target)
			const outcome = await actualOutcome()
			if (collect) {
				countAfterComparisons(info.target)
				// `effect` 讀到的是上游（D476 (A)、(C)）；沒有算完時，算它可能讀到的每一個。
				pendingChecks.push({ shown, direct: afterEffects.get(info.target) ?? [], upstream: [...outcome.given ? [] : outcome.parts.flatMap(part => [part.key, ...part.table?.direct ?? []]), ...afterReads.get(info.target) ?? []], attempted: attemptedAfter(info.target) })
			}
			if ('missing' in value) {
				report('unfinished', 'example.not_evaluable', at, `The value of ${info.display} cannot be computed: it reads ${nounNames(value.missing)}, which ${value.missing.length === 1 ? 'is' : 'are'} not an input column of this examples table (D312 point 5, D464).`, extra)
				return
			}
			if ('failed' in value) {
				if (value.unverifiable) report('unfinished', 'example.model_unverifiable', at, `${info.display}: ${value.failed}, so the row's value is expressed, not verified by the model (D455, D464).`, extra)
				else if (value.outOfRange) {
					const effects = (afterEffects.get(info.target) ?? []).join('\u0000')
					if (outOfRangeEffects.has(effects)) mark('example.effect_out_of_range', extra)
					else {
						outOfRangeEffects.add(effects)
						report('knownContradiction', 'example.effect_out_of_range', at, `With this row's values before ${opKey}, all within their declared ranges, ${value.failed} (D314, D463, D464).`, extra)
					}
				}
				else if (value.conflict) reportConflict((afterEffects.get(info.target) ?? []).join('\u0000'), at, value.failed, extra)
				else if (value.incomplete) report('checkIncomplete', 'example.evaluation_incomplete', at, `${info.display} was not checked: ${value.failed} (11 §7.4).`, extra)
				else report('unfinished', 'example.not_evaluable', at, `${info.display} cannot be computed: ${value.failed} (D464).`, extra)
				return
			}
			shown.actual = value.value as ExampleCellValue
			const wanted = storedToSchemaValue(expected, type, world.universe, world.lists)
			const relation = schemaValueRelation(world, type, wanted, value.value)
			if (relation === 'unordered') orderOnly(at, info.display, shownValue(wanted), shownValue(value.value), extra)
			else if (relation === 'different') {
				if (value.value === null && returned.has(info.target)) report('knownContradiction', 'example.mismatch', at, `${info.display}: the row expects ${shownValue(wanted)}, but ${await notReturned(info.target)}; leave ${info.display} out of this row, or return it from that outcome (D464).`, extra)
				else report('knownContradiction', 'example.mismatch', at, `${info.display}: the row expects ${shownValue(wanted)}, and the model computes ${shownValue(value.value)} after ${opKey} gives ${outcomeKey(outcome.id)} (D464).`, extra)
			}
		}

		// 4. 路徑上有 guard 的條件事件：用那一刻的快照和這一列的值求那張表，決策要產生這個事件（11 §7.4 的推得）。
		for (const step of guardSteps) {
			if (!snapshotAt(step.index)) continue
			const extra: Partial<ExampleFindingDetail> = { layer: 'lifecycle', event: step.event }
			const eventName = pathModel?.eventKey(step.event) ?? step.event
			guardResults.push({ step: step.index, event: eventName, table: step.table.key, status: 'consistent' })
			const outcome = await decide(step.table, step.index)
			// 主張目標：路徑走過這個條件事件就命中 guard，它本身就是斷言（事件要由決策產生）；結果在這一步的檢查做完之後讀（D455 第 (1) 點）。
			if (collect) {
				const key = exampleTargetKey.guard(step.table.id, step.position, eventPath!.lifecycleId)
				hits.add(key)
				pendingChecks.push({ shown: guardResults.at(-1)!, direct: [key, ...(outcome.targets?.direct ?? [])], upstream: outcome.targets?.upstream ?? [], attempted: outcome.targets?.attempted ?? [] })
			}
			if (outcome.status === 'missing') {
				// 缺輸入（D381：未完成）：每個 guard 事件合併成一筆，迴圈之後報。
				const entry = guardMissing.get(step.index) ?? { event: eventName, tables: new Set<string>(), inputs: new Set<string>(), rows: new Set<string>() }
				entry.tables.add(step.table.key)
				for (const input of outcome.inputs) entry.inputs.add(input)
				entry.rows.add(row.id)
				guardMissing.set(step.index, entry)
				Object.assign(guardResults.at(-1)!, { status: 'notEvaluable', code: 'example.not_evaluable' })
				continue
			}
			if (outcome.status !== 'decided') {
				undecided(outcome, step.table, rowAt, `whether the decision table ${step.table.key} produces ${eventName} (step ${step.index} of the eventPath)`, extra)
				continue
			}
			const produced = outcome.outputs.get(step.guard.output)
			const occurs = produced !== undefined && step.guard.values.some(value => sameStored(value, produced))
			guardResults.at(-1)!.produced = occurs
			if (!occurs)
				report('knownContradiction', 'example.mismatch', rowAt, `The eventPath takes ${eventName} at step ${step.index}, but with this row's values and the state there the decision table ${step.table.key} decides ${step.output} = ${label(world, produced)}, which does not produce ${eventName} (it needs ${step.guard.values.map(value => label(world, value)).join(' or ')}).`, extra)
		}

		// 4b. 路徑上由操作觸發的事件（D463 (4)、D493 (4)，見檔頭）：這一列在那一步的值要落在推出的 guard 裡。
		for (const step of operationSteps) {
			if (!snapshotAt(step.index)) continue
			const extra: Partial<ExampleFindingDetail> = { layer: 'operation', event: step.event }
			const eventName = pathModel?.eventKey(step.event) ?? step.event
			const where = `The eventPath takes ${eventName} at step ${step.index}, which the operation${step.operations.length === 1 ? '' : 's'} ${step.operations.join(', ')} trigger${step.operations.length === 1 ? 's' : ''}`
			if (pathDerived?.status !== 'complete') {
				report('unfinished', 'example.not_evaluable', rowAt, `${where}; whether the Rules anchored on ${step.operations.length === 1 ? 'it' : 'them'} select an outcome that triggers it cannot be computed for this row (${pathDerived?.reason ?? 'no guard'}) (11 §7.4, D463).`, extra)
				continue
			}
			const parts = pathDerived.regions.get(step.event) ?? []
			const known = new Map<string, StoredInput>()
			const missingInputs: string[] = []
			const missing = new Set<string>()
			/** 不限的欄（投影掉）：只有文字的錨點，和代進狀態之後還要看操作的參數的。 */
			const open = new Set<string>()
			/** 其中有的參數會讓它求不出的。 */
			const unanswered = new Set<string>()
			/** 值知道、但是有的參數會讓它求不出的，和原因：值符合的方塊有的呼叫會成立，不符合的不能說不成立。 */
			const wavering = new Map<string, Readonly<{ failed: string; incomplete?: true }>>()
			/** 這一列求不出的，和原因。 */
			const failed = new Map<string, Readonly<{ failed: string; incomplete?: true }>>()
			// 決定結果的表裡可能求不出值的欄，沒有規則看它也要算（D565）。
			for (const key of derivedKeys(parts)) {
				const found = await derivedValue(key, step.index)
				if (found === 'freeOrUnanswered') unanswered.add(key)
				if (found === 'free' || found === 'freeOrUnanswered') open.add(key)
				else if ('value' in found) {
					known.set(key, found.value)
					if (found.wavers !== undefined) {
						wavering.set(key, { failed: found.wavers })
						unanswered.add(key)
					}
				}
				else if ('missing' in found) {
					missingInputs.push(found.missing)
					missing.add(key)
				}
				else failed.set(key, found)
			}
			const numeric = (key: string) => {
				const type = pathDerived.variables.get(key)?.type
				return type?.type === 'integer' || type?.type === 'decimal' || type?.type === 'money'
			}
			const answers = new Set(parts.flatMap(part => part.tables.map(table => table.answer)))
			/**
			 * 這一列每個操作可能成立的方塊，和它看了哪些不知道的（D565）。`cells` 是方塊自己缺值或求不出的欄（值不符合、但是有的參數會讓它求不出的也算）；`lacking` 是它看的表裡缺值或求不出、會讓那張表沒有答案的欄；
			 * `tables` 是要沒有答案才成立、只有參數會讓它沒有答案的表。`open` 的欄不限；參數每次呼叫各自取值，要表有答案的方塊照舊算成立。
			 * `why` 是求不出來、不能說不會選到的方塊的原因（D568）：成立也不能說會發生。`certain` 是不管不知道的是什麼（缺值或求不出的欄是每一種值、沒有答案的表是每一種結果）都有方塊成立，同一個操作的方塊合起來看。
			 */
			const judged = parts.map((part) => {
				const { boxes, doubtful, tables } = part
				const lacking = new Map(tables.map(table => [table, [...table.failing].filter(key => failed.has(key) || missing.has(key))]))
				const maySilence = (table: typeof tables[number]) => table.never !== undefined || lacking.get(table)!.length > 0 || table.open || [...table.failing].some(key => unanswered.has(key))
				/** 沒有答案時要逐一試它給得出的結果：讀的欄不知道，或怎麼呼叫都沒有答案。 */
				const silent = tables.filter(table => table.never !== undefined || lacking.get(table)!.length > 0)
				const possibleOf = (region: StoredRegion, why?: string) => region.flatMap((box) => {
					const cells = Object.entries(box).filter(([key]) => !open.has(key) && !answers.has(key))
					const unmet = cells.flatMap(([key, cell]) => known.has(key) && cellHas(cell as StoredCell, known.get(key)!, numeric(key)) ? [] : [key])
					if (unmet.some(key => known.has(key) && !wavering.has(key))) return []
					if (!answersAllow(box, tables, table => maySilence(table) ? 'either' : 'answered')) return []
					return [{
						box,
						why,
						cells: unmet,
						lacking: tables.flatMap(table => Object.hasOwn(box, table.answer) ? lacking.get(table)! : []),
						tables: tables.flatMap(table => silent.includes(table) || answersAllow(box, [table], () => 'answered') ? [] : [table.table]),
					}]
				})
				const possible = possibleOf(boxes)
				const unknown = (key: string) => failed.has(key) || missing.has(key)
				const settled = possible.filter(item => item.cells.every(unknown)).map(item => item.box)
				const doubts = doubtful.flatMap(({ why, boxes: region }) => possibleOf(region, why))
				const never = tables.flatMap(table => table.never !== undefined && [...possible, ...doubts].some(item => Object.hasOwn(item.box, table.answer)) ? [table.never] : [])
				return { possible: [...possible, ...doubts], never, certain: covers(part, settled, table => silent.includes(table), unknown) }
			})
			if (judged.some(part => part.certain)) continue
			const possible = judged.flatMap(part => part.possible)
			const depends = new Set(possible.flatMap(item => [...item.cells, ...item.lacking]))
			const cause = [...failed, ...wavering].find(([key]) => depends.has(key))?.[1]
			if (cause) {
				report(cause.incomplete ? 'checkIncomplete' : 'unfinished', cause.incomplete ? 'example.evaluation_incomplete' : 'example.not_evaluable', rowAt, `${where}; whether the Rules anchored on ${step.operations.length === 1 ? 'it' : 'them'} select an outcome that triggers it cannot be computed for this row: ${cause.failed} (11 §7.4, D463).`, extra)
				continue
			}
			// 剩下的都是缺值。
			if (depends.size > 0) {
				const entry = derivedMissing.get(step.index) ?? { event: eventName, operations: step.operations, inputs: new Set<string>(), rows: new Set<string>() }
				for (const input of missingInputs) entry.inputs.add(input)
				entry.rows.add(row.id)
				derivedMissing.set(step.index, entry)
				continue
			}
			// 有操作的 `events` 讀不懂（手改 Git）：可能是它觸發的，不能說不會發生。
			if (pathDerived.unreadable !== undefined) {
				report('unfinished', 'example.not_evaluable', rowAt, `${where}; whether it can happen for this row cannot be computed: ${pathDerived.unreadable} (11 §7.4, D463).`, extra)
				continue
			}
			const doubtful = [...new Set([...possible.flatMap(item => item.why === undefined ? [] : [`${item.why}, this row's included`]), ...judged.flatMap(part => part.never)])].sort()
			if (doubtful.length > 0) {
				report('unfinished', 'example.not_evaluable', rowAt, `${where}; whether it can happen for this row cannot be computed: ${doubtful.join('; ')} (11 §7.4, D463, D568).`, extra)
				continue
			}
			// 有的參數會讓決定結果的表求不出答案。
			const undecidedTables = [...new Set(possible.flatMap(item => item.tables))].sort()
			if (undecidedTables.length > 0) {
				report('unfinished', 'example.not_evaluable', rowAt, `${where}; whether it can happen for this row cannot be computed: the decision table${undecidedTables.length === 1 ? '' : 's'} ${undecidedTables.join(', ')} may have no answer for some values of the operation's params (11 §7.4, D463, D565).`, extra)
				continue
			}
			report('knownContradiction', 'example.mismatch', rowAt, `${where}, but with this row's values and the state there the Rules anchored on ${step.operations.length === 1 ? 'it' : 'them'} select no outcome that triggers ${eventName} (the operations' params and text-only anchors are left open) (11 §7.4, D463, D493).`, extra)
		}

		// 4c. 系統自己挑的值（D524 (7)，見檔頭）：算出的結果沒有挑的寫 `null`，有挑的要符合限制。求不出結果時不判斷。
		/** 這一列給的值合不合一條 `choice` 的 Predicate。 */
		const checkChoiceRule = async (rule: string, predicate: string, outcome: StoredOutcome) => {
			const nouns = predicateReads(world, predicate, new Set(chosenNouns(outcome)))
			// 沒有欄、或已經報過寫了 `null` 的：求不出來是因為它，不再報一次。
			if (nouns.length === 0 || nouns.some(noun => !('value' in beforeValue(noun)))) return
			const at = `${rowAt}/values/${jsonPointer('', nounColumns.get(nouns[0]!)!).slice(1)}`
			const shown = world.keyOf(predicate) ?? predicate
			const extra: Partial<ExampleFindingDetail> = { layer: 'operation', operation: operation!, outcome: outcome.id, definition: predicate, rule }
			const result = await evaluate(predicate, finalCount)
			const status = invariantStatus(result)
			if (collect) checks.push({ result: status === 'holds' ? 'passed' : status === 'violated' ? 'mismatch' : 'not_evaluable', ...traceOf(predicate, new Set([predicate]), finalCount) })
			if (status === 'holds') return
			const names = nounNames(nouns)
			const why = invariantReason(result, nounNames)
			if (status === 'violated') report('knownContradiction', 'example.mismatch', at, `${names}: the row gives ${nouns.map(noun => shownValue(inputs.get(noun))).join(', ')}, and ${outcome.key} may only pick what meets the choice Rule ${rule}, whose Predicate ${shown} is false for this row (D524).`, extra)
			else if (status === 'incomplete') report('checkIncomplete', 'example.evaluation_incomplete', at, `Whether the picked ${names} meets the choice Rule ${rule} was not checked: ${why} (11 §7.4).`, extra)
			else if (status === 'outOfRange') report('knownContradiction', 'formula.result_out_of_range', at, `With this row's inputs, all within their declared ranges, computing the Predicate ${shown} of the choice Rule ${rule} gives a result outside its declared range (${why}) (D314).`, { ...extra, definition: (result.value?.status === 'failed' ? result.value.definition : undefined) ?? predicate })
			else report('unfinished', 'example.not_evaluable', at, `Whether the picked ${names} meets the choice Rule ${rule} cannot be computed: ${why} (D524).`, extra)
		}
		/** `fresh` 的值和要加進去的清單現有的識別值、同一次加進去的別的 `fresh` 都不同。 */
		const checkFresh = (outcome: StoredOutcome) => {
			const added = new Map<string, Map<string, string>>()
			for (const { noun, lists } of freshUses(world, operation!, outcome)) {
				const found = beforeValue(noun)
				if (!('value' in found)) continue
				const at = `${rowAt}/values/${jsonPointer('', nounColumns.get(noun)!).slice(1)}`
				const extra: Partial<ExampleFindingDetail> = { layer: 'operation', operation: operation!, outcome: outcome.id }
				const name = world.keyOf(noun) ?? noun
				const value = JSON.stringify(found.value)
				for (const id of lists) {
					const type = world.noun(id)?.type
					const identity = type?.type === 'list' ? type.fields.find(field => field.id === type.identity)?.key : undefined
					if (identity === undefined) continue
					const list = world.keyOf(id) ?? id
					const before = beforeValue(id)
					if (!('value' in before)) report('unfinished', 'example.not_evaluable', at, `Whether the picked ${name} differs from every ${identity} in ${list} cannot be computed: ${list} is not an input column of this examples table (D524).`, extra)
					else if (Array.isArray(before.value) && before.value.some(item => isRecord(item) && JSON.stringify(item[identity]) === value)) report('knownContradiction', 'example.mismatch', at, `${name}: the row gives ${shownValue(found.value)}, which ${list} already has as its ${identity}; ${outcome.key} picks a fresh value, different from all of them (D524).`, extra)
					const others = added.get(id) ?? new Map<string, string>()
					const same = others.get(value)
					if (same !== undefined) report('knownContradiction', 'example.mismatch', at, `${name}: the row gives ${shownValue(found.value)}, the same as ${same}, and ${outcome.key} adds both to ${list} as fresh values, so they must differ (D524).`, extra)
					added.set(id, others.set(value, name))
				}
			}
		}
		if (picked.size > 0 && operation !== undefined) {
			// 預期由外部系統決定的結果時照列寫的那個（D489 (3)）。
			const elsewhere = typeof expectedOutcome === 'string' && givenElsewhere.has(expectedOutcome)
			const actual = elsewhere ? { id: expectedOutcome } : await actualOutcome()
			const computed = actual.id
			const id = undecidable(expectedOutcome, actual) ? expectedOutcome as string : computed
			/** 先挑、再看挑到的那一個有沒有（17 §1.4 第 3 點），換掉之後挑的值不留下：這一列寫挑到的值或 `null` 都可以。 */
			const discarded = new Set(id === undefined || id === computed ? [] : chosenNouns(outcomes.find(item => item.id === computed)))
			const outcome = outcomes.find(item => item.id === id)
			if (outcome && !outcomes.some(outcomeRepaired)) {
				const own = new Set(chosenNouns(outcome))
				for (const noun of picked) {
					const column = nounColumns.get(noun)
					const name = world.keyOf(noun) ?? noun
					if (column === undefined) {
						if (own.has(noun)) pickMissing.set(noun, (pickMissing.get(noun) ?? new Set()).add(row.id))
						continue
					}
					const given = inputs.get(noun)
					const at = `${rowAt}/values/${jsonPointer('', column).slice(1)}`
					const extra: Partial<ExampleFindingDetail> = { layer: 'operation', operation, outcome: outcome.id }
					if (!own.has(noun) && given !== null && !discarded.has(noun)) report('knownContradiction', 'example.mismatch', at, `${name}: the row gives ${shownValue(given)}, but this row gives ${outcome.key}, which does not pick ${name}; write null (D524).`, extra)
					else if (own.has(noun) && given === null && !mayLack(world.noun(noun)?.type)) report('knownContradiction', 'example.mismatch', at, `${name}: the row gives null, but this row gives ${outcome.key}, which picks ${name}; write the value it picks (D524).`, extra)
				}
				for (const { rule, predicate } of choiceRules(world, operation, outcome.id)) await checkChoiceRule(rule, predicate, outcome)
				checkFresh(outcome)
			}
		}

		// 5. 預期欄：比對。
		for (const [columnId, expected] of Object.entries(row.expect)) {
			const entry = columns.get(columnId)!
			const at = `${rowAt}/expect/${jsonPointer('', columnId).slice(1)}`
			const shown = expectResults.get(columnId)!
			// 受測的操作的結果（D464 (1)、D490 (2)）。
			if (entry.info.kind === 'outcome') {
				await checkOutcome(columnId, expected, at, shown)
				continue
			}
			// after 欄（D464 (1)）：有 `definedBy` 的名詞用操作後的值重算定義（D468），其他名詞照結果的 `changes`、`returns` 和 `effect` 算。
			// 操作回傳的、有 `definedBy` 的名詞也一樣，不看是不是這個結果回傳的（D515）。
			if (entry.info.kind === 'after' && !graph.computed(entry.info.target)) {
				await checkAfter(columnId, entry.info, expected, at, shown)
				continue
			}
			const after = entry.info.kind === 'after'
			const moment = after ? AFTER : finalCount
			// 由定義算出的名詞（D468）：照它的定義比對。
			const expectedOf = expectTarget(after ? { ...entry.info, kind: 'noun' } : entry.info)
			const kind = expectedOf.kind
			const operationExtra: Partial<ExampleFindingDetail> = after && operation !== undefined ? { operation } : {}
			if (kind === 'output') {
				const output = expectedOf.output!
				const extra: Partial<ExampleFindingDetail> = { column: columnId, layer: 'decision', ...operationExtra }
				const outcome = await decide(output.table, moment)
				if (collect) pendingChecks.push({ shown, direct: outcome.targets?.direct ?? [], upstream: outcome.targets?.upstream ?? [], attempted: outcome.targets?.attempted ?? [] })
				if (outcome.status !== 'decided') {
					undecided(outcome, output.table, at, `the expected ${entry.info.display}`, extra)
					continue
				}
				const actual = outcome.outputs.get(output.id)
				if (actual !== undefined) shown.actual = typeof actual === 'string' && isUuidV7(actual) ? label(world, actual) : actual
				if (actual === undefined || !sameStored(expected, actual))
					report('knownContradiction', 'example.mismatch', at, `${entry.info.display}: the row expects ${label(world, expected)}, the decision table decides ${label(world, actual)}${after ? ` after ${opKey}` : ''}.`, extra)
				else if (outcome.raw && Object.hasOwn(outcome.raw.outputs, compiledName(output.id)))
					decidedOutputs.push({ table: output.table.id, inputs: outcome.raw.inputs, outputs: { [compiledName(output.id)]: outcome.raw.outputs[compiledName(output.id)] } })
				continue
			}
			const layer: ExampleFindingLayer = kind === 'predicate' ? 'predicate' : 'formula'
			const target = expectedOf.target
			const extra: Partial<ExampleFindingDetail> = { column: columnId, layer, definition: target, ...operationExtra }
			const result = await evaluate(target, moment)
			// after 欄的定義經過的 `effect` 和它們讀到的算上游（D455 (1)、D476 (A)）；算完定義才知道經過哪些。
			if (collect) pendingChecks.push({ shown, ...traceOf(target, new Set([target]), moment) })
			if (result.missing) {
				report('unfinished', 'example.not_evaluable', at, `The expected ${entry.info.display} cannot be computed: it reads ${nounNames(result.missing)}, which ${result.missing.length === 1 ? 'is' : 'are'} not an input column of this examples table (D312 point 5).`, extra)
				continue
			}
			if (result.failed !== undefined) {
				if (result.incomplete) report('checkIncomplete', 'example.evaluation_incomplete', at, `The expected ${entry.info.display} was not checked: ${result.failed} (11 §7.4).`, extra)
				else if (result.unverifiable) report('unfinished', 'example.model_unverifiable', at, `The expected ${entry.info.display} is expressed, not verified by the model: ${result.failed} (D455, D464).`, extra)
				else report('unfinished', 'example.not_evaluable', at, `The expected ${entry.info.display} cannot be computed: ${result.failed}.`, extra)
				continue
			}
			const value = result.value!
			if (value.status === 'failed') {
				if (value.code === 'RESULT_OUT_OF_RANGE') report('knownContradiction', 'formula.result_out_of_range', at, `With this row's inputs, all within their declared ranges, ${entry.info.display} computes a result outside its declared range (${value.message}) (D314).`, { ...extra, definition: value.definition ?? target })
				else if (value.code === 'EVALUATION_LIMIT') report('checkIncomplete', 'example.evaluation_incomplete', at, `Computing ${entry.info.display} for this row used up the evaluation budget (${value.message}), so it was not checked.`, extra)
				else report('unfinished', 'example.not_evaluable', at, `The expected ${entry.info.display} cannot be computed with this row's inputs (${value.code}: ${value.message}) (D312 point 5).`, extra)
				continue
			}
			shown.actual = value.value
			const declared = entry.info.type
			const relation = computedRelation(world, expected, value, declared?.type === 'states' ? undefined : declared)
			if (relation === 'unordered') orderOnly(at, entry.info.display, label(world, expected), shownValue(value.value), extra)
			if (relation === 'different')
				report('knownContradiction', 'example.mismatch', at, `${entry.info.display}: the row expects ${label(world, expected)}, the ${kind} computes ${shownValue(value.value)}${after ? ` after ${opKey}` : ''}.`, extra)
			else if (!after) expectedDefinitions.push(target)
		}
		// 6. 給齊了輸入的其他決策表（D380）：這一列寫出這個組合就是主張它會發生，落在宣告的不可能的組合裡是已知矛盾（D379）。表有 `eventPath` 那份
		// Lifecycle 的欄時，路徑經過的每個快照都算（列的值在整條事件序列上視為不變，比照 D355）；沒給齊輸入的表不報。
		/** 這一列的結果是填的、由環境決定的那一個（D578 (3)）。 */
		const outside = typeof expectedOutcome === 'string' && givenElsewhere.has(expectedOutcome) && (await actualOutcome()).given === true
		// 只看組合可不可能，表的答案沒有比對任何填的值。
		const resumeAfterTables = outside ? pauseCounting() : undefined
		for (const table of candidates) {
			if (infeasibleTables.has(table.id)) {
				tableResults.push({ table: table.key, status: 'infeasible', code: 'example.infeasible' })
				continue
			}
			const moments = eventPath && tableReadsLifecycle(table, eventPath.lifecycleId, world) ? Array.from({ length: finalCount + 1 }, (_, index) => index) : [finalCount]
			let shown: { table: string; status: ExampleResultStatus; code?: string } = { table: table.key, status: 'consistent' }
			for (const moment of moments) {
				const outcome = await decide(table, moment)
				if (outcome.status === 'missing' || outcome.status === 'failed') {
					shown = { table: table.key, status: outcome.status === 'failed' && outcome.incomplete ? 'incomplete' : 'notEvaluable' }
					break
				}
				if (outcome.status === 'infeasible') {
					undecided(outcome, table, rowAt, `the decision table ${table.key}`, { layer: 'decision' })
					shown = { table: table.key, status: 'infeasible', code: 'example.infeasible' }
					break
				}
			}
			tableResults.push(shown)
		}
		resumeAfterTables?.()
		/** invariant 的 Predicate：填了由環境決定的結果的列，求得出值才算數；求不出而被排除的列沒有比對它。 */
		const evaluateInvariant = async (predicate: string, step: number): Promise<DefinitionResult> => {
			if (outside) {
				const resume = pauseCounting()
				const result = await evaluate(predicate, step)
				resume()
				if (invariantStatus(result) === 'notEvaluable') return result
			}
			return evaluate(predicate, step)
		}
		// 7. invariant 錨點的 Predicate（W-03g1，見檔頭）：同一列同一個 Predicate 只求一次。依賴的公式超出範圍（D314）記在超出範圍的那個公式上，和預期欄、決策表的欄
		// 發現時相同（D355 第 3 點：矛盾在哪個定義上，不看從哪裡發現）；同一列同一個公式只報一次。
		const outOfRangeReported = new Set(findings.slice(rowStart).filter(finding => finding.code === 'formula.result_out_of_range' && finding.example?.definition !== undefined).map(finding => finding.example!.definition!))
		const beforeScope = invariantScope(row)
		// 操作後的快照（D493 (1)）：受測的操作觸發的事件讓列走到的快照也是列經過的快照，錨在那裡的狀態上的 invariant 用操作後的值求。快照求不出時不知道位置，
		// 不算落在錨定處（和路徑走不通相同）。同一個錨點操作前也在範圍裡時，結果只記一次（依據的列數不重複算），診斷照報。
		const afterScope: InvariantScopeEntry[] = []
		if (context.invariants && operation !== undefined) {
			for (const lifecycleId of touched) {
				if (!context.invariants.onLifecycle(lifecycleId).some(anchor => anchor.state !== undefined)) continue
				const found = await afterRows(lifecycleId)
				if (found === 'unchanged' || 'failed' in found) continue
				const [first, ...rest] = found.rows.map(at => found.reach.rows[at]!.states)
				for (const ref of first ?? []) {
					if (!rest.every(states => states.some(state => state.state === ref.state && sameMember(state.member, ref.member)))) continue
					for (const anchor of context.invariants.atState(lifecycleId, ref.member, ref.state)) afterScope.push({ anchor, via: 'position' })
				}
			}
		}
		const beforeKeys = new Set(beforeScope.map(entry => entry.anchor.key))
		for (const { anchor, via, after } of [...beforeScope.map(entry => ({ ...entry, after: false })), ...afterScope.map(entry => ({ ...entry, after: true }))]) {
			const result = await evaluateInvariant(anchor.predicate, after ? AFTER : finalCount)
			// 操作後的值超出範圍、兩筆 `effect` 算得不同：已知矛盾在 `effect` 上（和錨在操作上的 invariant 相同，D314、D464 (2)）。
			if (after && (result.outOfRange || result.conflict)) {
				if (!beforeKeys.has(anchor.key)) invariantOutcomes.push({ anchor: anchor.key, predicate: anchor.predicate, row: row.id, via, status: 'outOfRange' })
				const effects = [...afterEffects.values()].flat().join('\u0000')
				if (result.conflict) reportConflict(effects, rowAt, result.failed!, { layer: 'operation', ...(operation === undefined ? {} : { operation }) })
				else if (!outOfRangeEffects.has(effects)) {
					outOfRangeEffects.add(effects)
					report('knownContradiction', 'example.effect_out_of_range', rowAt, `With this row's values before ${opKey}, all within their declared ranges, ${result.failed} (D314, D463, D464).`, { layer: 'operation', ...(operation === undefined ? {} : { operation }) })
				}
				continue
			}
			const status = invariantStatus(result)
			if (!after || !beforeKeys.has(anchor.key)) invariantOutcomes.push({ anchor: anchor.key, predicate: anchor.predicate, row: row.id, via, status })
			// 主張目標：錨點的 Predicate 本身就是斷言（預期成立）；依位置進來、求不出而被排除的列不算命中（D355）。
			if (collect && !(status === 'notEvaluable' && via === 'position')) {
				const key = exampleTargetKey.invariant(anchor.key)
				const trace = traceOf(anchor.predicate, new Set([anchor.predicate]), after ? AFTER : finalCount)
				hits.add(key)
				checks.push({ result: status === 'holds' ? 'passed' : status === 'violated' ? 'mismatch' : 'not_evaluable', direct: [key, ...trace.direct], upstream: trace.upstream, attempted: trace.attempted })
			}
			if (status === 'holds') continue
			const shown = world.keyOf(anchor.predicate) ?? anchor.predicate
			const where = after
				? `After ${opKey}, this row is at the ${anchor.display} of the Lifecycle ${anchor.lifecycleId}`
				: via === 'position'
				? `This row is at the ${anchor.display} of the Lifecycle ${anchor.lifecycleId}`
				: `This Scenario demonstrates the Rule ${anchor.rule} and has no position on the Lifecycle ${anchor.lifecycleId}, so this row counts for its invariant anchor at the ${anchor.display}`
			const extra: Partial<ExampleFindingDetail> = { layer: 'predicate', definition: anchor.predicate, rule: anchor.rule, anchor: anchor.index, lifecycle: anchor.lifecycleId, via }
			const why = invariantReason(result, nounNames)
			if (status === 'violated') report('knownContradiction', 'example.invariant_violated', rowAt, `${where}, where the Rule ${anchor.rule} says the Predicate ${shown} holds, but with this row's values ${shown} is false (11 §6, D327).`, extra)
			else if (status === 'notEvaluable' && via === 'position') report('information', 'example.invariant_out_of_scope', rowAt, `${where}, but the Predicate ${shown} of its invariant anchor cannot be computed with this row (${why}), so the row is left out of that anchor's examples (D355).`, extra)
			else if (status === 'notEvaluable') report('unfinished', 'example.not_evaluable', rowAt, `${where}, but the Predicate ${shown} cannot be computed with this row (${why}); give the row what the Predicate reads (D355).`, extra)
			else if (status === 'incomplete') report('checkIncomplete', 'example.evaluation_incomplete', rowAt, `The Predicate ${shown} of the invariant anchor of the Rule ${anchor.rule} at the ${anchor.display} was not checked for this row: ${why} (11 §7.4).`, extra)
			else {
				const failing = (result.value?.status === 'failed' ? result.value.definition : undefined) ?? anchor.predicate
				if (outOfRangeReported.has(failing)) continue
				outOfRangeReported.add(failing)
				report('knownContradiction', 'formula.result_out_of_range', rowAt, `With this row's inputs, all within their declared ranges, computing the Predicate ${shown} of the invariant anchor of the Rule ${anchor.rule} gives a result of ${world.keyOf(failing) ?? failing} outside its declared range (${why}) (D314).`, { layer: 'formula', definition: failing })
			}
		}
		// 7b. 錨在受測的操作上的 invariant（見檔頭）：算出的結果等於錨點的 `outcome` 的列落在錨定處；Predicate 用操作後的值求。
		for (const anchor of operationInvariants) {
			const outcome = await actualOutcome()
			const shown = world.keyOf(anchor.predicate) ?? anchor.predicate
			const extra: Partial<ExampleFindingDetail> = { layer: 'predicate', definition: anchor.predicate, rule: anchor.rule, anchor: anchor.index, operation: anchor.operationId, outcome: anchor.outcome, via: 'position' }
			if (outcome.id === undefined) {
				// 求不出結果的列：不知道在不在錨定處，依位置排除，列成資訊（D355 (2)）。
				invariantOutcomes.push({ anchor: anchor.key, predicate: anchor.predicate, row: row.id, via: 'position', status: 'notEvaluable' })
				report('information', 'example.invariant_out_of_scope', rowAt, `This row tests ${opKey}, but its outcome cannot be computed (${outcome.reason}), so whether it is at ${anchor.display}, where the Rule ${anchor.rule} says the Predicate ${shown} holds, is unknown; the row is left out of that anchor's examples (D355, D464).`, extra)
				continue
			}
			if (outcome.id !== anchor.outcome) continue
			const result = await evaluateInvariant(anchor.predicate, AFTER)
			// 操作後的值超出範圍（`effect` 給的值超出名詞的範圍）：已知矛盾在 `effect` 上，不是這一列求不出 Predicate（D314、D464）。
			if (result.outOfRange) {
				invariantOutcomes.push({ anchor: anchor.key, predicate: anchor.predicate, row: row.id, via: 'position', status: 'outOfRange' })
				const effects = [...afterEffects.values()].flat().join('\u0000')
				if (outOfRangeEffects.has(effects)) continue
				outOfRangeEffects.add(effects)
				report('knownContradiction', 'example.effect_out_of_range', rowAt, `With this row's values before ${opKey}, all within their declared ranges, ${result.failed} (D314, D463, D464).`, { layer: 'operation', ...(operation === undefined ? {} : { operation }) })
				continue
			}
			// 讀到兩筆 `effect` 算得不同的操作後的值：已知矛盾在 `effect` 上（D464 (2)）。
			if (result.conflict) {
				// 和超出範圍一樣是已知矛盾，不是求不出而排除（D355）：錨點不算依據。
				invariantOutcomes.push({ anchor: anchor.key, predicate: anchor.predicate, row: row.id, via: 'position', status: 'outOfRange' })
				reportConflict([...afterEffects.values()].flat().join('\u0000'), rowAt, result.failed!, { layer: 'operation', ...(operation === undefined ? {} : { operation }) })
				continue
			}
			const status = invariantStatus(result)
			invariantOutcomes.push({ anchor: anchor.key, predicate: anchor.predicate, row: row.id, via: 'position', status })
			if (collect && status !== 'notEvaluable') {
				const key = exampleTargetKey.invariant(anchor.key)
				const trace = traceOf(anchor.predicate, new Set([anchor.predicate]), AFTER)
				hits.add(key)
				checks.push({ result: status === 'holds' ? 'passed' : status === 'violated' ? 'mismatch' : 'not_evaluable', direct: [key, ...trace.direct], upstream: trace.upstream, attempted: trace.attempted })
			}
			if (status === 'holds') continue
			const where = `This row tests ${opKey} and ${outcome.given && outcome.id === expectedOutcome ? 'gives' : 'the model gives'} ${outcomeKey(outcome.id)}, which is ${anchor.display}`
			const why = invariantReason(result, nounNames)
			if (status === 'violated') report('knownContradiction', 'example.invariant_violated', rowAt, `${where}, where the Rule ${anchor.rule} says the Predicate ${shown} holds after the operation, but with this row's values after it ${shown} is false (11 §6, D327, D464).`, extra)
			else if (status === 'notEvaluable') report('information', 'example.invariant_out_of_scope', rowAt, `${where}, but the Predicate ${shown} of its invariant anchor cannot be computed with this row's values after the operation (${why}), so the row is left out of that anchor's examples (D355, D464).`, extra)
			else if (status === 'incomplete') report('checkIncomplete', 'example.evaluation_incomplete', rowAt, `The Predicate ${shown} of the invariant anchor of the Rule ${anchor.rule} at ${anchor.display} was not checked for this row: ${why} (11 §7.4).`, extra)
			else {
				const failing = (result.value?.status === 'failed' ? result.value.definition : undefined) ?? anchor.predicate
				if (outOfRangeReported.has(failing)) continue
				outOfRangeReported.add(failing)
				report('knownContradiction', 'formula.result_out_of_range', rowAt, `With this row's values after ${opKey}, computing the Predicate ${shown} of the invariant anchor of the Rule ${anchor.rule} gives a result of ${world.keyOf(failing) ?? failing} outside its declared range (${why}) (D314).`, { layer: 'formula', definition: failing })
			}
		}
		if (!collect && outcomeMemo !== undefined && !contradicted) {
			// 看模型自己選到的結果，不看列填的由環境決定的那一個（D578 (3)）。
			const { id } = await composedOutcome()
			if (id !== undefined && !selected.has(id)) {
				// 這裡的求值只為了判斷列算不算數，不算「列求值到這個定義」（證據層級，D265）。
				targetsOnly = true
				if (await legalInput(id)) selected.add(id)
				targetsOnly = false
			}
		}
		// 操作的結果目標（D491 (2)）：列的受測的操作是這個操作、算出的結果是它就命中。結果欄不符時預期和算出的結果都是直接的目標（比照 D476 (C)）；求不出結果時，
		// 結果欄預期的那個結果算求不出。列填了由環境決定的結果時結果欄不比，看 after 欄：至少一個、而且都相符才通過（D578 (3)）。
		if (collect && tested && operation !== undefined && outcomeMemo === undefined && outcomeTargetBudget.remaining <= 0) {
			// 只為結果目標的合成預算用完：這一列可能給任何一個結果，只有操作的結果目標算還沒檢查。Rule 上的目標（錨點、Predicate、表的分支、`effect`）
			// 不受這份預算影響，照 validate 那一側的結果算：這種列 validate 本來就不求值，沒命中就是沒命中、照樣是缺口（PR #296 review）。
			for (const item of outcomes) uncheckedTargets.push(exampleTargetKey.operationOutcome(operation, item.id))
		}
		else if (collect && tested && operation !== undefined) {
			// validate 已經為結果欄、after 欄或 invariant 合成過就用那一次；沒有時只為目標合成（`targetsOnly`）。
			targetsOnly = outcomeMemo === undefined
			const computed = await actualOutcome()
			targetsOnly = false
			const target = (id: string) => exampleTargetKey.operationOutcome(operation, id)
			const expected = typeof expectedOutcome === 'string' && outcomes.some(item => item.id === expectedOutcome) ? expectedOutcome : undefined
			if (expected !== undefined && computed.given && computed.id === expected) {
				hits.add(target(expected))
				const after = [...expectResults.values()].filter(item => columns.get(item.column)?.info.kind === 'after').map(item => checkResultOf(item.status))
				if (after.length > 0) checks.push({ result: after.includes('mismatch') ? 'mismatch' : after.every(item => item === 'passed') ? 'passed' : 'not_evaluable', direct: [target(expected)], upstream: [], attempted: [] })
			}
			else if (expected !== undefined && undecidable(expected, computed)) {
				hits.add(target(expected))
				checks.push({ result: 'not_evaluable', direct: [target(expected)], upstream: [], attempted: [] })
			}
			else if (computed.id !== undefined) {
				hits.add(target(computed.id))
				if (expected !== undefined) checks.push({ result: expected === computed.id ? 'passed' : 'mismatch', direct: [...new Set([target(expected), target(computed.id)])], upstream: [], attempted: [] })
			}
			else if (expected !== undefined) checks.push({ result: 'not_evaluable', direct: [target(expected)], upstream: [], attempted: [] })
		}
		if (collect) {
			for (const definition of effectDefinitions) if (uncountedDefinitions.has(definition)) reach(definition)
			const formulas = new Map<string, ExampleValue>()
			for (const [id, result] of settled) if (!uncountedSettled.has(id) && result.value?.status === 'value' && world.definition(id)?.kind === 'formula') formulas.set(id, result.value.value)
			rowFacts.push({ row: row.id, definitions: readDefinitions, comparisons, tables: tableValues, nouns: inputs, formulas, expected: expectedDefinitions, decided: decidedOutputs })
			for (const pending of pendingChecks) checks.push({ result: checkResultOf(pending.shown.status), direct: pending.direct, upstream: pending.upstream, attempted: pending.attempted })
			rowTargets.push({ row: row.id, hits: [...hits], checks, ...(uncheckedTargets.length > 0 ? { unchecked: [...new Set(uncheckedTargets)] } : {}) })
		}
		finish()
	}
	for (const [noun, rows] of pickMissing) {
		const name = world.keyOf(noun) ?? noun
		findings.push({ level: 'advisory', kind: 'unfinished', code: 'example.not_evaluable', path: '/examples/inputs', message: `${rows.size === 1 ? 'One row gives' : `${rows.size} rows give`} an outcome that picks ${name}, which is not an input column of this examples table, so what it picks was not checked. Add an input column for ${name}, with null in the rows whose outcome does not pick it (D524).`, example: { rows: [...rows], layer: 'operation', ...(operation === undefined ? {} : { operation }) } })
	}
	for (const [step, entry] of derivedMissing) {
		const rows = [...entry.rows]
		findings.push({ level: 'advisory', kind: 'unfinished', code: 'example.not_evaluable', path: `/eventPath/events/${step}`, message: `The eventPath takes ${entry.event} at step ${step}, which the operation${entry.operations.length === 1 ? '' : 's'} ${entry.operations.join(', ')} trigger${entry.operations.length === 1 ? 's' : ''}, but ${rows.length} row(s) do not give what the Rules anchored on ${entry.operations.length === 1 ? 'it' : 'them'} read (${[...entry.inputs].join('; ')}), so whether one of them selects an outcome that triggers the event cannot be computed for them: ${rows.join(', ')} (D312 point 5, D381, D463).`, example: { rows, layer: 'operation', event: entry.event } })
	}
	for (const [step, entry] of guardMissing) {
		const tables = [...entry.tables]
		const rows = [...entry.rows]
		findings.push({ level: 'advisory', kind: 'unfinished', code: 'example.not_evaluable', path: `/eventPath/events/${step}`, message: `The eventPath takes ${entry.event} at step ${step}, which the decision table${tables.length === 1 ? '' : 's'} ${tables.join(', ')} guard${tables.length === 1 ? 's' : ''}, but ${rows.length} row(s) do not give what ${tables.length === 1 ? 'the table reads' : 'the tables read'} (${[...entry.inputs].join('; ')}), so whether the decision produces the event cannot be computed for them: ${rows.join(', ')} (D312 point 5, D381).`, example: { rows, layer: 'lifecycle', event: entry.event } })
	}
	return { findings, rows: results, invariants: invariantOutcomes, facts: rowFacts, targets: rowTargets, budgetExhausted, reached: reachedRules, ...(operation === undefined || collect ? {} : { selected: { operation, outcomes: selected } }) }
}

/** 一列對一個 Predicate 的求值結果換成 {@link InvariantRowStatus}：超過上限是檢查沒有完成，依賴的公式超出範圍是 D314 的矛盾，其他求不出值的是求不出。 */
function invariantStatus(result: DefinitionResult): InvariantRowStatus {
	if (result.missing) return 'notEvaluable'
	if (result.failed !== undefined) return result.incomplete ? 'incomplete' : 'notEvaluable'
	const value = result.value!
	if (value.status === 'failed') return value.code === 'RESULT_OUT_OF_RANGE' ? 'outOfRange' : value.code === 'EVALUATION_LIMIT' ? 'incomplete' : 'notEvaluable'
	return value.value === true ? 'holds' : 'violated'
}

/** 求不出 Predicate 的原因（訊息用）。 */
function invariantReason(result: DefinitionResult, nounNames: (ids: readonly string[]) => string): string {
	if (result.missing) return `it reads ${nounNames(result.missing)}, which ${result.missing.length === 1 ? 'is' : 'are'} not an input column of this examples table`
	if (result.failed !== undefined) return result.failed
	const value = result.value
	if (value === undefined) return 'it has no value'
	return value.status === 'failed' ? `${value.code}: ${value.message}` : ''
}

type InvariantScopeEntry = Readonly<{ anchor: InvariantAnchor; via: InvariantScopeVia }>

/** 例子表的一個狀態欄：欄 ID、Lifecycle 和 member 路徑。 */
type StateInput = Readonly<{ columnId: string; lifecycleId: string; member?: readonly string[] }>

/**
 * 一個 Scenario 的每一列在 invariant 錨點的範圍（和一致性檢查同一份判斷，{@link scopeOfInvariants}）：Impact 用它找錨點範圍內的列（21 §5〔共識：D383〕）。
 * 狀態欄直接讀存放的欄（不看欄能不能用）；`eventPath` 的位置照 `lifecycles` 的模型重放。沒有例子表時每一列都是空的。
 * `operationLifecycles` 是受測的操作觸發事件、`creates` 的 Lifecycle（D493 (1)）：操作後的快照要先求出結果才知道，這裡不求值，錨在它們的狀態上的錨點都算進來（只會多）。
 */
export function invariantRowScope(data: JsonObject, lifecycles: ExampleLifecycleLookup, invariants: InvariantAnchorIndex, operationLifecycles: ReadonlySet<string> = new Set()): (row: StoredExamples['rows'][number]) => readonly InvariantScopeEntry[] {
	const examples = examplesOf(data)
	if (!examples) return () => []
	const after = [...operationLifecycles].sort().flatMap(id => invariants.onLifecycle(id).filter(anchor => anchor.state !== undefined).map(anchor => ({ anchor, via: 'position' as const })))
	if (after.length > 0) {
		const scope = invariantRowScope(data, lifecycles, invariants)
		return (row) => {
			const before = scope(row)
			const keys = new Set(before.map(entry => entry.anchor.key))
			return [...before, ...after.filter(entry => !keys.has(entry.anchor.key))]
		}
	}
	const eventPath = eventPathOf(data)
	const pathModel = eventPath ? lifecycles(eventPath.lifecycleId)?.model : undefined
	const states: StateInput[] = []
	for (const column of examples.inputs) {
		const source = column.source as Readonly<{ lifecycleId?: unknown; member?: unknown }>
		if (typeof source.lifecycleId === 'string') states.push({ columnId: column.id, lifecycleId: source.lifecycleId, ...(Array.isArray(source.member) ? { member: source.member as string[] } : {}) })
	}
	return scopeOfInvariants(data, eventPath, pathModel, states, invariants)
}

/**
 * 一個 Scenario 的列在 invariant 錨點的範圍（11 §6〔共識：D327、D355〕，`invariant-anchors.ts`）：
 * - 有 `eventPath` 時，重放經過的每個快照（初始狀態和每一步之後）和路徑上的事件，對照錨定在那份 Lifecycle 上的錨點；路徑走不通或沒有重放完時不知道位置，不算落在
 *   任何錨定處（重放本身另有診斷）。每一列共用同一條路徑。
 * - 狀態欄：列寫的狀態，對照同一份 Lifecycle、同一個 member 路徑上的狀態錨點。
 * - `demonstrates`：Scenario `demonstrates` 的 Rule 的錨點裡，Scenario 在錨定處沒有位置的〔推得：D327、D354〕：沒有那份 Lifecycle 的 `eventPath`，而且狀態錨點
 *   沒有同一個 member 路徑的狀態欄（合成裡別的 member 的狀態欄不說明這個 member 在哪裡）。事件錨點只看 `eventPath`：狀態欄說明不了事件史，用狀態欄的列對事件錨點
 *   來說位置未知（〔共識：D385〕）。
 * 每個 Scenario 算一次，每一列只另外查狀態欄；沒有給 `invariants` 時每一列都是空的。
 */
function scopeOfInvariants(data: JsonObject, eventPath: EventPath | undefined, pathModel: LifecycleModel | undefined, states: readonly StateInput[], invariants: InvariantAnchorIndex | undefined): (row: StoredExamples['rows'][number]) => readonly InvariantScopeEntry[] {
	if (!invariants) return () => []
	const memberKey = (lifecycleId: string, member: readonly string[] | undefined) => `${lifecycleId}\u0000${(member ?? []).join('.')}`
	const withMemberColumns = new Set<string>()
	for (const column of states) withMemberColumns.add(memberKey(column.lifecycleId, column.member))
	/**
	 * Scenario 在錨定處有沒有位置：那份 Lifecycle 的 `eventPath`；狀態錨點另外要同一個 member 路徑的狀態欄。狀態欄說明不了事件史，所以事件錨點只看 `eventPath`
	 * （11 §6〔共識：D385〕）。
	 */
	const positioned = (anchor: InvariantAnchor): boolean => anchor.lifecycleId === eventPath?.lifecycleId || (anchor.state !== undefined && withMemberColumns.has(memberKey(anchor.lifecycleId, anchor.member)))
	const fixed: InvariantScopeEntry[] = []
	if (eventPath && pathModel) {
		const onPath = invariants.onLifecycle(eventPath.lifecycleId)
		const visited = onPath.length > 0 ? replayVisitedStates(pathModel, eventPath.events) : undefined
		if (visited) {
			const events = new Set(eventPath.events)
			for (const anchor of onPath) {
				const hit = anchor.event !== undefined ? events.has(anchor.event) : visited.has(pathModel.compiledStateKey({ state: anchor.state!, ...(anchor.member ? { member: anchor.member } : {}) }))
				if (hit) fixed.push({ anchor, via: 'position' })
			}
		}
	}
	const demonstrated = Array.isArray(data.demonstrates) ? [...new Set(data.demonstrates.filter((item): item is string => typeof item === 'string'))] : []
	for (const rule of demonstrated) for (const anchor of invariants.ofRule(rule)) if (!positioned(anchor)) fixed.push({ anchor, via: 'demonstrates' })
	return (row) => {
		if (states.length === 0) return fixed
		const list = [...fixed]
		for (const column of states) {
			const value = row.values[column.columnId]
			if (typeof value === 'string') for (const anchor of invariants.atState(column.lifecycleId, column.member, value)) list.push({ anchor, via: 'position' })
		}
		return list
	}
}
/**
 * 一個世界裡的決策表索引（每個世界建一次；實際上已刪除的 Rule 的表不算）。`direct` 依名詞或 Lifecycle 查；公式、Predicate 的欄依閉包讀的名詞查（`byNoun`；
 * 閉包不讀名詞的不算：列沒有給它任何值），一個 Scenario 只看自己的名詞碰到的項目，不掃整個世界（閉包讀的名詞由 `closureReads` 快取）。`guards` 依 Lifecycle 和
 * 事件查路徑上的 guard。
 */
type TableIndex = Readonly<{
	direct: ReadonlyMap<string, readonly WorldDecisionTable[]>
	byNoun: ReadonlyMap<string, readonly Readonly<{ nouns: readonly string[]; tables: readonly WorldDecisionTable[] }>[]>
	/** 讀由定義算出的名詞、決策表的輸出的表（D468）：給齊與否要沿依賴看。 */
	computed: readonly WorldDecisionTable[]
	guards: ReadonlyMap<string, readonly GuardEntry[]>
}>

/** 一個 guard：所在的表、輸出和值，`position` 是它在表的 `guards` 裡的位置（主張目標的定位，D455 第 (1) 點）。 */
type GuardEntry = Readonly<{ table: WorldDecisionTable; guard: Readonly<{ output: string; values: readonly StoredValue[] }>; output: string; position: number }>

const tableIndexes = new WeakMap<ExpressionWorld, TableIndex>()

const guardKey = (lifecycleId: string, event: string) => `${lifecycleId}\u0000${event}`

function tableIndex(world: ExpressionWorld): TableIndex {
	const found = tableIndexes.get(world)
	if (found) return found
	const direct = new Map<string, WorldDecisionTable[]>()
	const viaDefinition = new Map<string, WorldDecisionTable[]>()
	const computed = new Set<WorldDecisionTable>()
	const add = (map: Map<string, WorldDecisionTable[]>, key: string, table: WorldDecisionTable) => {
		const list = map.get(key) ?? []
		if (!list.includes(table)) map.set(key, [...list, table])
	}
	for (const table of world.decisionTables()) {
		if (table.deleted || world.ruleDeleted(table.rule)) continue
		for (const column of tableInputs(table)) {
			const source = column.source
			const target = source.lifecycleId ?? source.noun
			if (typeof target === 'string') add(direct, target, table)
			// 操作欄（D489 (2)）：依它決定的操作查（受測的操作是它的值，D464 (1)）。
			if (source.operation === true) for (const operation of decidingOperations(world.rule(table.rule)?.data.anchors)) add(direct, operation, table)
			if (typeof source.output === 'string' || (typeof source.noun === 'string' && definedByOf(world.noun(source.noun)?.data))) computed.add(table)
			const definition = source.formula ?? source.predicate
			if (typeof definition === 'string') add(viaDefinition, definition, table)
		}
	}
	const byNoun = new Map<string, Readonly<{ nouns: readonly string[]; tables: readonly WorldDecisionTable[] }>[]>()
	for (const [definition, tables] of viaDefinition) {
		const read = closureReads(world, definition)
		if (!read) continue
		const nouns = read.nouns
		for (const noun of nouns) byNoun.set(noun, [...(byNoun.get(noun) ?? []), { nouns, tables }])
		// 讀 Lifecycle 狀態的公式、Predicate 欄（D463）：比照 Lifecycle 欄，依那份 Lifecycle 查。
		for (const state of read.states) for (const table of tables) add(direct, state.lifecycleId, table)
		if (read.outputs.length > 0 || nouns.some(noun => definedByOf(world.noun(noun)?.data))) for (const table of tables) computed.add(table)
	}
	// 路徑上的 guard：條件事件的 condition 錨點和那條 Rule 的決策表的 guard（實際上已刪除的 Rule 不算）。
	const guards = new Map<string, GuardEntry[]>()
	for (const rule of world.rules()) {
		if (world.ruleDeleted(rule.id)) continue
		const table = world.decisionTableOf(rule.id)
		if (!table) continue
		const anchors = (Array.isArray(rule.data.anchors) ? rule.data.anchors : []).filter((anchor): anchor is Record<string, unknown> & JsonObject => isRecord(anchor))
		for (const [position, guard] of (Array.isArray(table.table.guards) ? table.table.guards : []).entries()) {
			if (!isRecord(guard) || typeof guard.event !== 'string' || typeof guard.output !== 'string' || !Array.isArray(guard.values)) continue
			const output = Array.isArray(table.table.outputs) ? table.table.outputs.find(item => isRecord(item) && item.id === guard.output) : undefined
			const entry: GuardEntry = { table, guard: { output: guard.output, values: guard.values as StoredValue[] }, output: isRecord(output) && typeof output.key === 'string' ? output.key : guard.output, position }
			// 一個 guard 在每份 Lifecycle 上算一次：同一個事件的 condition 錨點可能不只一個（例如 member 路徑不同），依 Lifecycle 收成集合。
			const lifecycles = new Set(anchors.filter(anchor => anchor.kind === 'condition' && anchor.event === guard.event && typeof anchor.lifecycleId === 'string').map(anchor => anchor.lifecycleId as string))
			for (const lifecycleId of lifecycles) {
				const key = guardKey(lifecycleId, guard.event)
				guards.set(key, [...(guards.get(key) ?? []), entry])
			}
		}
	}
	const index: TableIndex = { direct, byNoun, computed: [...computed], guards }
	tableIndexes.set(world, index)
	return index
}

/** 一欄的值域裡的任何一個值（給不影響決定的欄）。 */
function anyLiteral(type: ValueType): unknown {
	const value = 'optional' in type && type.optional ? null
		: type.type === 'boolean' ? true
			: type.type === 'enum' ? type.values[0]!.id
				: type.type === 'states' ? type.states[0]!
					: type.min ?? type.max ?? '0'
	return literalFor(type, value)
}

type TableInput = Readonly<{ id: string; source: Readonly<{ noun?: unknown; formula?: unknown; predicate?: unknown; output?: unknown; lifecycleId?: unknown; member?: unknown; operation?: unknown }> }>

function tableInputs(table: WorldDecisionTable): readonly TableInput[] {
	return (Array.isArray(table.table.inputs) ? table.table.inputs : []).filter((column): column is JsonObject & TableInput => isRecord(column) && isRecord(column.source))
}

/**
 * 一個例子表的列給齊了全部輸入的決策表（D380）：每個輸入欄都有值——名詞欄是例子表的輸入名詞；公式、Predicate 欄的閉包只讀這些名詞；Lifecycle 欄是 `eventPath`
 * 那份 Lifecycle（值來自路徑的快照），或同一個 member 的狀態欄（D354）。每一列都給每個輸入欄（11 §2），所以是 Scenario 層級的集合。一致性檢查和 Impact
 * （例子列的依賴，21 §5〔推得：D330、D357、D380〕）用同一份。受測的操作回傳的名詞操作前沒有值：只有別的操作的列看的那種欄（{@link returnedColumnsOfOthers}）不必給。由定義算出的名詞和決策表的輸出（D468）算出來的值也算給了：它們依賴的都給齊時算（輸出是上游的表
 * 給齊了輸入），讀它們的表也是候選。和公式欄的規則一樣（閉包不讀名詞的不算），表至少要有一個欄（直接或沿定義、上游的表）讀到這一列給的值（輸入名詞或
 * Lifecycle 的狀態）：只讀常數算出的名詞、輸出的表，一個值都沒拿到，不算這一列給齊了輸入。操作欄（D489 (2)）的值是受測的操作（`operation`，D464 (1)）：
 * 是這張表決定的操作時算給了，而且算這一列給的值。
 */
export function exampleInputTables(examples: StoredExamples, world: ExpressionWorld, eventPath: EventPath | undefined, operation?: string): readonly WorldDecisionTable[] {
	const index = tableIndex(world)
	const nouns = new Set<string>()
	const lifecycles = new Set<string>(eventPath ? [eventPath.lifecycleId] : [])
	const states = new Set<string>()
	for (const column of examples.inputs) {
		const source = column.source as Readonly<{ noun?: unknown; lifecycleId?: unknown; member?: unknown }>
		if (typeof source.noun === 'string') nouns.add(source.noun)
		else if (typeof source.lifecycleId === 'string') {
			lifecycles.add(source.lifecycleId)
			states.add(stateKey(source.lifecycleId, Array.isArray(source.member) ? source.member as string[] : undefined))
		}
	}
	const found = new Set<WorldDecisionTable>()
	for (const target of [...nouns, ...lifecycles, ...(operation === undefined ? [] : [operation])]) for (const table of index.direct.get(target) ?? []) found.add(table)
	for (const noun of nouns) for (const entry of index.byNoun.get(noun) ?? []) for (const table of entry.tables) found.add(table)
	for (const table of index.computed) found.add(table)
	const graph = definitionGraph(world)
	/** 正在看的表（依賴繞回自己時不算給了：循環是 B 級，D468）。 */
	const visiting = new Set<string>()
	const returned = returnedOnlyAfter(world, operation)
	const tableGiven = new Map<string, boolean>()
	const allGiven = (table: WorldDecisionTable): boolean => {
		const known = tableGiven.get(table.id)
		if (known !== undefined) return known
		if (visiting.has(table.id)) return false
		visiting.add(table.id)
		const unaffecting = operation === undefined ? undefined : returnedColumnsOfOthers(world, table, operation, returned)
		const result = tableInputs(table).every(column => unaffecting?.has(column.id) || given(column, table))
		visiting.delete(table.id)
		tableGiven.set(table.id, result)
		return result
	}
	const outputGiven = (id: string): boolean => {
		const output = worldOutputs(world).get(id)
		return output !== undefined && allGiven(output.table)
	}
	/** 正在看的定義（循環上的名詞不代換、閉包會讀回自己：不算給了，循環由依賴圖報）。 */
	const visitingDefinitions = new Set<string>()
	const closureGiven = (definition: string): boolean => {
		if (visitingDefinitions.has(definition)) return false
		const read = closureReads(world, definition)
		if (read === undefined) return false
		visitingDefinitions.add(definition)
		const result = read.nouns.every(nounGiven) && read.outputs.every(outputGiven) && read.states.every(stateGiven)
		visitingDefinitions.delete(definition)
		return result
	}
	const nounGiven = (noun: string): boolean => {
		const definition = graph.computed(noun)
		if (!definition) return nouns.has(noun)
		return definition.kind === 'output' ? outputGiven(definition.target) : closureGiven(definition.target)
	}
	/** 一個 Lifecycle 狀態有沒有給：`eventPath` 那份 Lifecycle（路徑的快照），或同一個 member 的狀態欄（和 Lifecycle 欄相同）。 */
	const stateGiven = (state: Readonly<{ lifecycleId: string; member?: readonly string[] }>): boolean => state.lifecycleId === eventPath?.lifecycleId || states.has(stateKey(state.lifecycleId, state.member))
	/** 操作欄：受測的操作是這張表決定的操作（`decidingOperations`）。 */
	const operationGiven = (table: WorldDecisionTable): boolean => operation !== undefined && decidingOperations(world.rule(table.rule)?.data.anchors).includes(operation)
	const given = (column: TableInput, owner?: WorldDecisionTable): boolean => {
		const source = column.source
		if (source.operation === true) return owner !== undefined && operationGiven(owner)
		if (typeof source.noun === 'string') return nounGiven(source.noun)
		if (typeof source.output === 'string') return outputGiven(source.output)
		if (typeof source.lifecycleId === 'string') return source.lifecycleId === eventPath?.lifecycleId || states.has(stateKey(source.lifecycleId, Array.isArray(source.member) ? source.member as string[] : undefined))
		const definition = typeof source.formula === 'string' ? source.formula : typeof source.predicate === 'string' ? source.predicate : undefined
		return definition !== undefined && closureGiven(definition)
	}
	/** 一個欄的值是不是（直接或沿定義、上游的表）來自這一列給的值；循環上不算。 */
	const touching = new Map<string, boolean>()
	const touchingNow = new Set<string>()
	const remember = (key: string, compute: () => boolean): boolean => {
		const known = touching.get(key)
		if (known !== undefined) return known
		if (touchingNow.has(key)) return false
		touchingNow.add(key)
		const result = compute()
		touchingNow.delete(key)
		touching.set(key, result)
		return result
	}
	const tableTouches = (table: WorldDecisionTable): boolean => remember(`table:${table.id}`, () => tableInputs(table).some(column => touches(column, table)))
	const outputTouches = (id: string): boolean => {
		const output = worldOutputs(world).get(id)
		return output !== undefined && tableTouches(output.table)
	}
	const closureTouches = (definition: string): boolean => remember(`definition:${definition}`, () => {
		const read = closureReads(world, definition)
		return read !== undefined && (read.nouns.some(nounTouches) || read.outputs.some(outputTouches) || read.states.some(stateGiven))
	})
	const nounTouches = (noun: string): boolean => {
		const definition = graph.computed(noun)
		if (!definition) return nouns.has(noun)
		return definition.kind === 'output' ? outputTouches(definition.target) : closureTouches(definition.target)
	}
	const touches = (column: TableInput, owner?: WorldDecisionTable): boolean => {
		const source = column.source
		if (source.operation === true) return given(column, owner)
		if (typeof source.noun === 'string') return nounTouches(source.noun)
		if (typeof source.output === 'string') return outputTouches(source.output)
		if (typeof source.lifecycleId === 'string') return given(column)
		const definition = typeof source.formula === 'string' ? source.formula : typeof source.predicate === 'string' ? source.predicate : undefined
		return definition !== undefined && closureTouches(definition)
	}
	return [...found].filter(table => !table.deleted && !world.ruleDeleted(table.rule) && allGiven(table) && tableTouches(table))
}

/** `states` 是閉包讀的 Lifecycle 狀態（`{ state, in }`，D463）：每個 Lifecycle 和 member 一筆。 */
/** `computed` 是換成定義的名詞（{@link Closure.substituted}），不在 `nouns` 裡。 */
type ClosureReads = Readonly<{ nouns: readonly string[]; computed: readonly string[]; outputs: readonly string[]; states: readonly Readonly<{ lifecycleId: string; member?: readonly string[] }>[] }>
const closureReadCache = new WeakMap<ExpressionWorld, Map<string, ClosureReads | null>>()

/**
 * 一個定義的閉包讀值的名詞和決策表輸出（解析不到時是 undefined；每個世界、每個定義算一次）。只當公式型別（`{ noun }`）的名詞不算：它的值沒有被讀（D468），
 * 而 D485 教的 `type: { noun: <由這個公式算出的名詞> }` 算進來會讓公式讀回自己。
 */
function closureReads(world: ExpressionWorld, definition: string): ClosureReads | undefined {
	let cache = closureReadCache.get(world)
	if (!cache) closureReadCache.set(world, cache = new Map())
	const known = cache.get(definition)
	if (known !== undefined) return known ?? undefined
	const closure = closureOf(world, [definition])
	const found = closure.problems.length > 0 ? null : { nouns: [...closure.nouns].filter(noun => !closure.typeOnly.has(noun)), computed: [...closure.substituted.keys()], outputs: [...closure.outputs], states: [...closure.states.values()].map(variable => ({ lifecycleId: variable.lifecycleId, ...(variable.member ? { member: variable.member } : {}) })) }
	cache.set(definition, found)
	return found ?? undefined
}

/** 讀到的一個 Lifecycle 狀態：哪一份、哪個 member（根是 FSM 時沒有）。 */
export type StateRead = Readonly<{ lifecycleId: string; member?: readonly string[] }>

const stateReads = new WeakMap<ExpressionWorld, Map<string, readonly StateRead[]>>()

/**
 * 一張表的輸入、一個定義、名詞或輸出的值跟著哪些 Lifecycle 的哪些 member 的狀態變：直接有那份 Lifecycle 的欄、閉包讀那份 Lifecycle 的狀態（`{ state, in }`，D463），或沿決策表的輸出、
 * 由定義算出的名詞（D468）讀到這兩種的上游。每個世界、每個起點算一次。
 */
export function statesReadBy(world: ExpressionWorld, start: Readonly<{ kind: 'table' | 'definition' | 'noun' | 'output'; id: string }>): readonly StateRead[] {
	let cache = stateReads.get(world)
	if (!cache) stateReads.set(world, cache = new Map())
	const key = `${start.kind}:${start.id}`
	const known = cache.get(key)
	if (known !== undefined) return known
	const found = new Map<string, StateRead>()
	const note = (lifecycleId: string, member: readonly string[] | undefined) => found.set(stateKey(lifecycleId, member), { lifecycleId, ...(member && member.length > 0 ? { member } : {}) })
	const graph = definitionGraph(world)
	const outputs = worldOutputs(world)
	const seen = new Set<string>()
	const once = (mark: string) => {
		if (seen.has(mark)) return false
		seen.add(mark)
		return true
	}
	const viaTable = (table: WorldDecisionTable | undefined): void => {
		if (!table || !once(`table:${table.id}`)) return
		for (const { source } of tableInputs(table)) {
			if (typeof source.lifecycleId === 'string') note(source.lifecycleId, Array.isArray(source.member) ? source.member as string[] : undefined)
			else if (typeof source.output === 'string') viaTable(outputs.get(source.output)?.table)
			else if (typeof source.noun === 'string') viaNoun(source.noun)
			else if (typeof source.formula === 'string') viaDefinition(source.formula)
			else if (typeof source.predicate === 'string') viaDefinition(source.predicate)
		}
	}
	const viaDefinition = (definition: string): void => {
		if (!once(`definition:${definition}`)) return
		const read = closureReads(world, definition)
		if (!read) return
		for (const state of read.states) note(state.lifecycleId, state.member)
		for (const output of read.outputs) viaTable(outputs.get(output)?.table)
		for (const noun of read.nouns) viaNoun(noun)
	}
	const viaNoun = (noun: string): void => {
		const computed = graph.computed(noun)
		if (!computed || !once(`noun:${noun}`)) return
		if (computed.kind === 'output') viaTable(outputs.get(computed.target)?.table)
		else viaDefinition(computed.target)
	}
	if (start.kind === 'table') viaTable(world.decisionTable(start.id))
	else if (start.kind === 'output') viaTable(outputs.get(start.id)?.table)
	else if (start.kind === 'noun') viaNoun(start.id)
	else viaDefinition(start.id)
	const result = [...found.values()]
	cache.set(key, result)
	return result
}

/** 決策表的每一欄（在 `inputs` 的位置）讀到哪些狀態：Lifecycle 欄讀的那一個，其他的沿定義、輸出讀到的（{@link statesReadBy}）。`columns` 有給時只算這些欄（欄的 ID）。 */
export function columnStatesRead(world: ExpressionWorld, table: WorldDecisionTable, columns?: ReadonlySet<string>): readonly Readonly<{ id: string; position: number; states: readonly StateRead[] }>[] {
	const stored = Array.isArray(table.table.inputs) ? table.table.inputs : []
	return tableInputs(table).filter(column => columns === undefined || columns.has(column.id)).map((column) => {
		const { lifecycleId, member } = column.source
		const states = typeof lifecycleId === 'string'
			? [{ lifecycleId, ...(Array.isArray(member) && member.length > 0 ? { member: member as string[] } : {}) }]
			: columnReadStarts(table, new Set([column.id])).flatMap(start => statesReadBy(world, start))
		return { id: column.id, position: stored.indexOf(column as never), states }
	})
}

/** 一張表的輸入或一個定義的值會不會跟著這份 Lifecycle 的狀態變（{@link statesReadBy}）。 */
function readsLifecycle(world: ExpressionWorld, start: Readonly<{ kind: 'table' | 'definition'; id: string }>, lifecycleId: string): boolean {
	return statesReadBy(world, start).some(state => state.lifecycleId === lifecycleId)
}

/** 受測的操作的結果觸發事件、`creates` 的 Lifecycle（D493；Impact 和矛盾範圍的 {@link invariantRowScope} 用）。 */
export function operationLifecycles(worlds: readonly ExpressionWorld[], operation: string | undefined): ReadonlySet<string> {
	const found = new Set<string>()
	if (operation === undefined) return found
	for (const world of worlds) {
		for (const outcome of world.operation(operation)?.outcomes ?? []) {
			for (const event of outcome.events ?? []) found.add(event.lifecycleId)
			if (outcome.creates !== undefined) found.add(outcome.creates)
		}
	}
	return found
}

/**
 * 一個名詞、定義、決策表的輸出或決策表的輸入讀到的名詞（遞移：沿 Predicate、公式的閉包、由定義算出的名詞 `definedBy` 和上游的決策表，D468）。由定義算出的名詞
 * 本身也算讀到。閉包有解析不了的引用時是 undefined（不知道讀什麼）。操作的參數投影掉的欄（D463 (4) 推出的 guard）和 guard 讀的值被操作改掉的提醒（D405 的假設）用。
 */
export function nounsReadBy(world: ExpressionWorld, start: Readonly<{ kind: 'noun' | 'definition' | 'output' | 'table'; id: string }>): ReadonlySet<string> | undefined {
	const graph = definitionGraph(world)
	const outputs = worldOutputs(world)
	const found = new Set<string>()
	const seen = new Set<string>()
	let unknown = false
	const once = (mark: string) => {
		if (seen.has(mark)) return false
		seen.add(mark)
		return true
	}
	const viaTable = (table: WorldDecisionTable | undefined) => {
		if (!table || !once(`table:${table.id}`)) return
		for (const column of tableInputs(table)) {
			const source = column.source
			if (typeof source.output === 'string') viaOutput(source.output)
			else if (typeof source.noun === 'string') viaNoun(source.noun)
			else if (typeof source.formula === 'string') viaDefinition(source.formula)
			else if (typeof source.predicate === 'string') viaDefinition(source.predicate)
		}
	}
	const viaOutput = (output: string) => {
		const held = outputs.get(output)?.table
		if (!held) unknown = true
		else viaTable(held)
	}
	const viaDefinition = (definition: string) => {
		if (!once(`definition:${definition}`)) return
		const read = closureReads(world, definition)
		if (!read) {
			unknown = true
			return
		}
		for (const noun of read.nouns) viaNoun(noun)
		for (const output of read.outputs) viaOutput(output)
	}
	const viaNoun = (noun: string) => {
		if (!once(`noun:${noun}`)) return
		found.add(noun)
		const computed = graph.computed(noun)
		if (computed?.kind === 'output') viaOutput(computed.target)
		else if (computed) viaDefinition(computed.target)
	}
	if (start.kind === 'noun') viaNoun(start.id)
	else if (start.kind === 'definition') viaDefinition(start.id)
	else if (start.kind === 'output') viaOutput(start.id)
	else viaTable(world.decisionTable(start.id))
	return unknown ? undefined : found
}

/**
 * 一個操作會回傳（`returns`）、只在回傳它的結果之後才有值的名詞：沒有 `definedBy` 的（D515）。有 `definedBy` 的操作前、操作後都照定義算，和一般由定義算出的名詞相同，不在裡面。「操作前有沒有值」
 * 都看這一份：例子列、試算、決策表的欄、condition 和 `effect` 的 B 級檢查、invariant 讀得到的操作後的值。invariant 要不要「操作前就成立」的前提是另一個判斷，有 `definedBy` 的也不加（`operation-conclusions.ts` 的 `invariantPremise`）。
 */
export function returnedOnlyAfter(world: ExpressionWorld, operationId: string | undefined): ReadonlySet<string> {
	const returned = returnedNouns(operationId === undefined ? [] : world.operation(operationId)?.outcomes ?? [])
	return new Set([...returned].filter(noun => definedByOf(world.noun(noun)?.data) === undefined))
}

/** 讀的起點：名詞、定義、決策表的輸出或決策表的輸入。 */
export type ReadStart = Readonly<{ kind: 'noun' | 'definition' | 'output' | 'table'; id: string }>

/**
 * 這些起點讀到 `targets` 裡的哪些名詞（遞移，和 {@link nounsReadBy} 走同樣的路）。由定義算出的名詞在公式、Predicate 裡換成定義之後也算讀到它（`nounsReadBy` 只列換完還在的），
 * 解析不了的引用略過（它另外有自己的診斷）。操作的 `returns` 用（`operation-returns.ts`）。
 */
export function targetNounsRead(world: ExpressionWorld, starts: readonly ReadStart[], targets: ReadonlySet<string>): readonly string[] {
	if (targets.size === 0) return []
	const graph = definitionGraph(world)
	const outputs = worldOutputs(world)
	const found = new Set<string>()
	const seen = new Set<string>()
	const queue: ReadStart[] = [...starts]
	while (queue.length > 0) {
		const { kind, id } = queue.pop()!
		if (seen.has(`${kind}:${id}`)) continue
		seen.add(`${kind}:${id}`)
		if (kind === 'noun') {
			if (targets.has(id)) found.add(id)
			const computed = graph.computed(id)
			if (computed) queue.push({ kind: computed.kind === 'output' ? 'output' : 'definition', id: computed.target })
		}
		else if (kind === 'output') {
			const table = outputs.get(id)?.table
			if (table) queue.push({ kind: 'table', id: table.id })
		}
		else if (kind === 'table') {
			const table = world.decisionTable(id)
			if (table) queue.push(...columnReadStarts(table))
		}
		else {
			const read = closureReads(world, id)
			for (const noun of [...read?.nouns ?? [], ...read?.computed ?? []]) queue.push({ kind: 'noun', id: noun })
			for (const output of read?.outputs ?? []) queue.push({ kind: 'output', id: output })
		}
	}
	return [...found].sort()
}

/**
 * 從這些起點讀到 `target` 最短的一條路上經過的名詞（由定義算出的，照讀的順序；不含 `target`）。直接讀、只經過公式、Predicate、決策表讀，或讀不到時是空的。診斷的訊息用：說出是經過哪個名詞讀到的。
 */
export function nounsReadThrough(world: ExpressionWorld, starts: readonly ReadStart[], target: string): readonly string[] {
	const graph = definitionGraph(world)
	const seen = new Set<string>()
	const queue = starts.map(start => ({ start, via: [] as readonly string[] }))
	for (let at = 0; at < queue.length; at++) {
		const { start: { kind, id }, via } = queue[at]!
		if (kind === 'noun' && id === target) return via
		if (seen.has(`${kind}:${id}`)) continue
		seen.add(`${kind}:${id}`)
		const next = (kind: ReadStart['kind'], ids: readonly string[], through = via) => queue.push(...ids.map(id => ({ start: { kind, id }, via: through })))
		if (kind === 'noun') {
			const computed = graph.computed(id)
			if (computed) next(computed.kind === 'output' ? 'output' : 'definition', [computed.target], [...via, id])
		}
		else if (kind === 'output') {
			const table = worldOutputs(world).get(id)?.table
			if (table) next('table', [table.id])
		}
		else if (kind === 'table') {
			const table = world.decisionTable(id)
			if (table) queue.push(...columnReadStarts(table).map(start => ({ start, via })))
		}
		else {
			// 逐個定義走（`direct`）：閉包把由定義算出的名詞換成定義，看不出是經過誰。
			const closure = closureOf(world, [id])
			const direct = closure.direct.get(id)
			if (!direct) continue
			next('noun', direct.nouns.filter(noun => !closure.typeOnly.has(noun) || closure.substituted.has(noun)))
			next('output', direct.outputs)
			next('definition', [...direct.formulas, ...direct.predicates])
		}
	}
	return []
}

/** 決策表的欄直接讀的東西（Lifecycle 欄、操作欄不讀名詞）；`columns` 有給時只算這些欄（欄的 ID）。 */
export function columnReadStarts(table: WorldDecisionTable, columns?: ReadonlySet<string>): readonly ReadStart[] {
	return tableInputs(table).filter(column => columns === undefined || columns.has(column.id)).flatMap(({ source }): readonly ReadStart[] => {
		if (typeof source.output === 'string') return [{ kind: 'output', id: source.output }]
		if (typeof source.noun === 'string') return [{ kind: 'noun', id: source.noun }]
		if (typeof source.formula === 'string') return [{ kind: 'definition', id: source.formula }]
		return typeof source.predicate === 'string' ? [{ kind: 'definition', id: source.predicate }] : []
	})
}

/**
 * 決定好幾個操作的結果的表裡，讀到 `operation` 回傳的名詞（`returned`）、但適用 `operation` 的列都不看的欄（{@link columnsLookedAt}）：那一欄是什麼值都不影響這個操作的結果，所以不必有值。
 * 沒有回傳名詞、或分不出列屬於哪個操作時是空的。
 */
export function returnedColumnsOfOthers(world: ExpressionWorld, table: WorldDecisionTable, operation: string, returned: ReadonlySet<string>): ReadonlySet<string> {
	const looked = returned.size === 0 ? undefined : columnsLookedAt(table.table, world.rule(table.rule)?.data.anchors, operation)
	if (looked === undefined) return new Set()
	return new Set(tableInputs(table).map(column => column.id).filter(id => !looked.has(id) && targetNounsRead(world, columnReadStarts(table, new Set([id])), returned).length > 0))
}

function tableReadsLifecycle(table: WorldDecisionTable, lifecycleId: string, world: ExpressionWorld): boolean {
	return readsLifecycle(world, { kind: 'table', id: table.id }, lifecycleId)
}

/** 路徑上每個有 guard 的條件事件：guard 所在的表、輸出和值（實際上已刪除的 Rule 不算；索引每個世界建一次）。 */
export function guardsOnPath(lifecycleId: string, events: readonly string[], world: ExpressionWorld): readonly Readonly<{ index: number; event: string; table: WorldDecisionTable; guard: Readonly<{ output: string; values: readonly StoredValue[] }>; output: string; position: number }>[] {
	const guards = tableIndex(world).guards
	return events.flatMap((event, index) => (guards.get(guardKey(lifecycleId, event)) ?? []).map(item => ({ index, event, ...item })))
}

/** 一份 Lifecycle 上全部的 guard（每個條件事件的 guard 所在的表、輸出和值；W-05 的 guard 抽象用，11 §7.4〔共識：D396、D405〕）。 */
export function guardsOfLifecycle(lifecycleId: string, world: ExpressionWorld): readonly Readonly<{ event: string; table: WorldDecisionTable; guard: Readonly<{ output: string; values: readonly StoredValue[] }>; output: string }>[] {
	const prefix = guardKey(lifecycleId, '')
	return [...tableIndex(world).guards].filter(([key]) => key.startsWith(prefix)).flatMap(([key, entries]) => entries.map(item => ({ event: key.slice(prefix.length), ...item })))
}

function sameMember(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
	return (left ?? []).join('.') === (right ?? []).join('.')
}

/** 例子表的一個值（存放的寫法）：boolean、字串，集合的 enum 值 ID 陣列（D466），以欄位 ID 為 key 的 `record`（D498 (3)），或 null（沒給，D498 (1)）。 */
export type ExampleValue = null | StoredValue | readonly string[] | EvaluationPlainValue

/** 兩個存放的值相同（數值依數學上的值，D369）。 */
function sameStored(left: unknown, right: unknown): boolean {
	if (isDecimalString(left) && isDecimalString(right)) return compareDecimals(left, right) === 0
	return left === right
}

/**
 * 存放的預期值和算出的值相同：enum 的預期存 ID，算出的是傳輸值；數值依數學上的值；duration、instant 依秒數；集合存 enum 值 ID 的陣列，算出的是
 * 傳輸值的陣列，不看順序（D465、D466）。只有沒宣告 `ordered` 的清單順序不同時是 `unordered`（{@link typedValueRelation}）。
 */
function computedRelation(world: ExpressionWorld, expected: unknown, value: Extract<EvaluationValue, { status: 'value' }>, type: StoredNounType | undefined): ReturnType<typeof typedValueRelation> {
	// `record`（D498 (3)）和清單公式的結果：存放的寫法（欄位 ID、enum 值 ID）換成和算出的值一樣的寫法再逐欄位比。
	if (value.type === 'record' || value.type === 'list') return type !== undefined && expected !== null ? schemaValueRelation(world, type, storedToSchemaValue(expected, type, world.universe, world.lists), value.value) : 'different'
	// 集合：存放的寫法（enum 值 ID）換成和算出的值一樣的寫法再比，不看順序。
	if (value.type === 'set') return type?.type === 'set' && sameRichValue(type, storedToSchemaValue(expected, type, world.universe, world.lists), value.value, world.lists) ? 'same' : 'different'
	return sameComputed(world, expected, value) ? 'same' : 'different'
}

function sameComputed(world: ExpressionWorld, expected: unknown, value: Extract<EvaluationValue, { status: 'value' }>): boolean {
	if (value.type === 'duration' || value.type === 'instant') return sameRichValue(value, expected, value.value)
	if (value.type === 'text') return expected === value.value
	if (typeof expected === 'string' && isUuidV7(expected)) return world.enumValue(expected)?.value === value.value
	return sameStored(expected, value.value)
}

const NOT_GIVEN = 'no value'

/** 值的顯示：enum 值和狀態寫傳輸值或 `key`；集合寫成傳輸值的 JSON 陣列。 */
function label(world: ExpressionWorld, value: unknown): string {
	if (value === undefined) return '(nothing)'
	if (value === null) return NOT_GIVEN
	if (Array.isArray(value)) return JSON.stringify(value.map(item => typeof item === 'string' && isUuidV7(item) ? world.enumValue(item)?.value ?? item : item))
	if (typeof value === 'string' && isUuidV7(value)) return world.enumValue(value)?.value ?? value
	if (isRecord(value)) return JSON.stringify(schemaShown(world, value))
	return String(value)
}

/** 一筆 `record`（D498 (3)）的存放寫法換成顯示用的：欄位寫 `key`，enum 值寫傳輸值。 */
function schemaShown(world: ExpressionWorld, value: unknown): unknown {
	if (Array.isArray(value)) return value.map(item => schemaShown(world, item))
	if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([field, entry]) => [world.fieldOf(field)?.key ?? field, schemaShown(world, entry)]))
	return typeof value === 'string' && isUuidV7(value) ? world.enumValue(value)?.value ?? value : value
}

/** 宣告為不可能的組合在訊息裡的寫法：它在決策表裡的位置（組合沒有 `key`，讀回來的 key 檢視順序相同）。`name` 是編譯後的名稱。 */
function infeasibleAt({ table }: WorldDecisionTable, name: string): string {
	const id = compiledNamesToIds(name)
	const index = (Array.isArray(table.infeasible) ? table.infeasible : []).findIndex(item => isRecord(item) && item.id === id)
	return index < 0 ? id : `/decisionTable/infeasible/${index}`
}

/** 操作在訊息裡的名稱（`key`，沒有時是 ID）。 */
export function operationName(world: ExpressionWorld, id: string): string {
	const key = world.operation(id)?.data.key
	return typeof key === 'string' ? key : id
}

/** 例子表的一格的值（存放的寫法），或讀取和試算顯示的算出的值：after 欄的 list 是 record 的陣列（JSON Schema 的寫法）。 */
export type ExampleCellValue = ExampleValue | readonly Readonly<Record<string, unknown>>[]

/**
 * 兩個照名詞的 JSON Schema 寫的值相同（after 欄，D464）：數值依數學上的值，duration、instant 依秒數，集合不看順序，list 逐筆逐欄位比（順序要相同），`record` 逐欄位比。
 */
function sameSchemaValue(world: ExpressionWorld, type: StoredNounType, left: unknown, right: unknown, only?: ReadonlySet<string>): boolean {
	return sameTypedValue(type, left, right, world.lists, sameSchemaScalar(world), only)
}

/** {@link sameSchemaValue}，只有沒宣告 `ordered` 的清單順序不同時是 `unordered`，算相同（11 §2「順序和相同」）。 */
function schemaValueRelation(world: ExpressionWorld, type: StoredNounType, left: unknown, right: unknown): ReturnType<typeof typedValueRelation> {
	return typedValueRelation(type, left, right, world.lists, sameSchemaScalar(world))
}

const sameSchemaScalar = (world: ExpressionWorld) => (type: StoredScalarType | undefined, left: unknown, right: unknown): boolean => {
	// 只有數值照數學上的值比：文字的 `1.10` 和 `1.1` 不同。
	if ((type?.type === 'integer' || type?.type === 'decimal' || type?.type === 'money') && isDecimalString(left) && isDecimalString(right)) return compareDecimals(left, right) === 0
	return type && isRichType(type) ? sameRichValue(type, left, right, world.lists) : left === right
}

/**
 * 一筆 `effect` 對 list 名詞改的欄位（key）：`map` 的 `set` 列的欄位；不是 `map`（整個 list 一起設定）時算改了每個欄位，和任何 `map` 的 `effect` 都重疊
 * 〔推得：D495 (2)〕。
 */
export function effectListFields(entry: unknown, type: StoredListType): ReadonlySet<string> {
	if (!isRecord(entry) || entry.op !== 'map' || !isRecord(entry.set)) return new Set(type.fields.map(field => field.key))
	const set = entry.set
	return new Set(type.fields.filter(field => Object.hasOwn(set, field.id)).map(field => field.key))
}

/** list 名詞的操作後的值以欄位為單位合併（D495 (2)）：`base` 的每一筆照抄，`fields` 換成 `other` 同一筆的值（`map` 不改筆數，兩邊一樣長）。 */
function mergeListFields(base: unknown, other: unknown, fields: readonly string[]): unknown {
	if (fields.length === 0 || !Array.isArray(base) || !Array.isArray(other)) return base
	return base.map((item, index) => {
		const from = other[index]
		if (!isRecord(item) || !isRecord(from)) return item
		const copy: Record<string, unknown> = { ...item }
		for (const field of fields) {
			// 沒有值的欄位不寫（D498 (1)）。
			if (Object.hasOwn(from, field)) copy[field] = from[field]
			else delete copy[field]
		}
		return copy
	})
}
