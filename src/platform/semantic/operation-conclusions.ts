import { canonicalExpressionDecimal, evaluateExpressionFollowUp, evaluateExpressionProperty, sampleExpression, type ExpressionDiagnostic, type ExpressionInputs, type ExpressionBounded, type ExpressionFollowUpClaim, type ExpressionSampleCounts } from 'bedrock/expression'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic } from '../../domain/validation'
import { anchorsOf, isOperationAnchor } from './anchors'
import { isAbsence, localDefinitionTypes, validateDecisionTable, type StoredAbsence, type StoredCell, type StoredCondition, type StoredDecisionTable, type StoredInterval, type ValueType } from './decision-table'
import { checkDecisionTable, type DecisionTableCheck, type LifecycleDomainResolver } from './decision-table-check'
import type { StoredRegion } from './decision-table-compile'
import { definedByOf } from './defined-by'
import type { ProofCheckLimits } from './check-limits'
import { conditionInItem, definedInItem, definedSource } from './definedness'
import { definitionGraph } from './definition-graph'
import { callOnly, conditionalGiven, neverGiven, pairHolds, refConnected, resizedLists, valueGiven } from './effect-values'
import { activeProofLimits } from './check-limits'
import { underPicks } from './choice-checks'
import { claimGate, claimLimitText, withoutResult, type ClaimGate } from './claim-plan'
import { runClaim } from './claim-runner'
import type { ClaimSubject } from './claim-slice'
import { checkClaimResult, mayDivideByZero, mayLackValue, mayTie, proveClaim } from './expression-check'
import { closureOf, compileDefinitions, declaredInputs, inputsAgain, inputsBack, show, shownMessage, type Closure, type StateVariable } from './expression-compile'
import { ruleEffects, walkProperty, type ExpressionReference, type RuleEffect } from './expression-format'
import { ABSENT_READ, absentAt, absentFix, absentText, DIVISION_FIX, missingOf, NOT_REACHED, reachesHolds, readsOptional, reportsFailure, TIED_FIX, TIED_READ, settledIf, tooFew, neverReached, avoidUndefined, undefinedElsewhere, undefinedText, type UndefinedElsewhere, type UndefinedParts, unfinishedOf, unfinishedText, unsettledBy, type FailureKind, type MissingValue, type SampledInputs, type SamplingDetail } from './expression-sampling'
import { formulaValueType, worldOutputs, type ExpressionWorld, type WorldDecisionTable, type WorldOperation } from './expression-world'
import { lifecycleCompiledName, lifecycleElementIdOfName } from './lifecycle-elements'
import { onlyIfOf, type StoredField, type StoredNounType } from './noun-type'
import { answered, changedFields, changedWhen, entryFits, everyItem, fieldsAfter, listChange, listMap, mergedListEntry, resizes, type ListChange } from './list-map'
import { allOf, anyOf, FALSE, notOf, readField, TRUE } from './stored-conditions'
import { returnedOnlyAfter, targetNounsRead } from './examples-check'
import { columnReferences, computedNouns, outputName, outputReads, outputsRead } from './output-reads'
import { operationChoices, outcomeEventsRepaired, outcomeRepaired, outcomeReturns, returnedNouns, type StoredOutcome, type StoredOutcomeEvent } from './operation'
import { unpickedByEffect } from './operation-choices'
import { operationOutcomeSources, type OutcomeSource } from './operation-composition'
import { firstUnavailable, lifecycleReach, replacementsFrom, resolveUnavailable, type EventAvailability, type LifecycleReach } from './operation-lifecycle'
import { nounUses, returnedReadByConditions, returnedReadByEffect, returnWritable } from './operation-returns'
import { callParams, jointEffect, operationAnchoredRules } from './operation-under-test'

/**
 * 結論衝突的比對（建模擴充第 7 步；11 §7.4「建模擴充的新檢查」〔共識：D464 (2)、D495〕，D361）：模型上（不只是例子列）的兩種已知矛盾。
 *
 * - **兩個 `effect` 不一致**（`effect.conflict`）：同一個操作、同一個結果，有好幾條 Rule 的 `effect` 改同一個名詞。前提是合成選到這個結果的情況（D495 (1)），在
 *   前提下找得到讓兩個運算式值不同的輸入就是已知矛盾。兩個運算式在操作前的值上直接比（不經 `followUp`：算出的值超出名詞範圍也照樣比）；純量名詞比兩個值，list 名詞
 *   以欄位為單位（D495 (2)），只比兩個都用 `map` 改的欄位：`forall` 每一筆，兩個 `map` 算出的欄位值相同。好幾個 `effect` 時每一對都比（只比共同欄位的相等不會
 *   遞移）。enum 和集合先放寬成完整值域再比（{@link sameValueOf}）。每個（結果、名詞）一筆，位置是操作的 `/outcomes/<i>`，`target` 是名詞。
 * - **`effect` 違反同一個結果的 invariant**（`anchor.effect_breaks_invariant`）：錨在操作上的 invariant 錨點，前提是合成選到這個結果的情況，再加上操作前的值滿足
 *   invariant；`followUp` 是這個結果的全部 `effect`（`changes`、`returns` 列的、Predicate 讀得到的名詞，好幾個 `effect` 改同一個 list 時照欄位合併），`holds` 是 invariant 的 Predicate 讀操作後的值
 *   （D361 的 `run: "followUp"`，D464 (2)）；沒有 `effect` 時操作後的值就是操作前的值。位置是 invariant Rule 的 `/anchors/<i>`。
 *
 *   Predicate 讀到這個操作回傳（`returns`，邏輯格式擴充 3a，docs/rfc/research/logic-extension.md §4.1）的名詞時（沿定義讀到也算），證明不用「操作前就滿足 invariant」這個前提：回傳的資料只屬於這一次呼叫（D515），操作前滿不滿足對它沒有意義。
 *   有沒有 `definedBy` 都一樣（{@link invariantReturnedReads}）；操作前有沒有值是另一個判斷（`returnedOnlyAfter`），只決定這個結果之後算不算得出來。拿掉前提才找得到反例、
 *   加上時沒有的，分不出是真的矛盾還是操作前本來就不該有的資料，算檢查沒有完成；加上前提（操作前沒有值的名詞任取一個值）還有反例才是已知矛盾。算出 Predicate 的值用到的（Predicate 和相關的 `effect`）全部只屬於這一次呼叫時
 *   （{@link readsOnlyThisCall}：這個操作的 `params`、系統挑的、回傳的名詞和由它們算出的，沒有存下來的資料），拿掉的前提沒有限制存下來的資料，反例直接是已知矛盾，不管選到這個結果的條件讀什麼（D525）。
 *
 *   Predicate 讀到的（沿定義讀到也算）全部是只屬於這一次呼叫的 `params` 時，也不用這個前提（D521，{@link invariantPremise}）：操作不改它們，「操作前就滿足」就是結論，加上去錯的也證得出來。
 *   這個前提沒有限制存下來的資料，所以拿掉之後的反例直接是已知矛盾，不管選到這個結果的條件讀什麼（和其他 invariant 的反例一樣，D464 (2)）。有一部分是存下來的資料（包括這個操作任何一個
 *   結果 `changes` 列的參數）或 Lifecycle 的狀態時照舊加前提。
 *
 * - **`effect` 會不會讀到沒給的值**（`effect.value_absent`，D498 (1)；設計 research/logic-extension.md §2.3，未完成，和除以 0 相同）：確定選到這個結果時，`set` 的運算式讀到沒有的值，
 *   或算出沒有值、要放進必填的名詞或欄位。前提保證有值的（例如 condition 錨點的 Predicate 已經問過 `isPresent`）查得出一定有，不報。位置是 Rule 的 `/expression/effects/<i>`。
 *
 * - **`effect` 會不會並列**（`effect.order_tied`，D498 (2)；設計 §3.2，未完成）：同樣的前提下，`set` 用到的取第一筆有好幾筆並列、結果又不同。閉包沒有取第一筆時不問。
 *
 * - **`effect` 求不求得出值**（`effect.evaluation_failure`，D540，未完成）：同樣的前提下，`set` 自己寫的除法除以 0。只有自己寫了除數會變的除法時才問；引用的公式自己報（`formula.evaluation_failure`）。
 *
 * - **操作後的值合不合型別**（`effect.result_out_of_range`、`effect.ref_target_missing`，D519）：另外放在 `effect-results.ts`，用這裡的前提、合成和證明。
 *
 * **前提**（{@link outcomePremise}，D495 (1)；D463 (3)、D493 (2)、D494）：合成選到的結果 Y 的條件（{@link selectionOf}，直接照每條 condition、permission Rule 給的結果寫，規則和
 * 例子列的合成相同），再加上 Y 最後換成這個結果的狀態條件（{@link selectionFrom}：Y 的事件依序都可用時是 Y，不可用時換成 `whenUnavailable`；條件寫成操作之前的快照
 * `{ state, in }`），各個 Y 取聯集。**確定**選到這個結果的部分，反例算得出不同的值，是已知矛盾（D464 (2)、D472）。另外有一部分求不出是不是它時（{@link OutcomePremise} 的
 * `open`：給結果的表有缺口、互相矛盾或讀到的值求不出，好幾個 `success` 沒有表決定，換結果遇到循環或沒有 `whenUnavailable` 而它可能就是選到的那個，Lifecycle 讀不到、組合太多），
 * 那些輸入可能發生時，沒有反例是檢查沒有完成，不算證明，也不報 `anchor.invariant_vacuous`。寫法：Predicate 欄換成那個 Predicate（比 18 §2.1 各自獨立取值的假設更精確）；名詞、
 * 公式、決策表輸出的欄換成比較；別的 Lifecycle 的狀態欄換成 `{ state, in }`；只有文字的錨點投影掉（任何值都可能）。`source: "environment"` 的結果不受條件和表的列限制，只排除表宣告不可能的組合（D517）。證明裡讀到的決策表輸出
 * 照表算（{@link outputFacts}，D468；只對操作前的值成立），表沒有單一答案的輸入（缺口、互相矛盾）也是求不出（{@link undecidedIn}），由輸出算出的名詞（`definedBy: { output }`）
 * 就是那個輸出（{@link computedNouns}），讀到的 Lifecycle 狀態變數只取可達的狀態（D355：只看列經過的快照）。反例要是真的：同一份 Lifecycle 的好幾個 member 落在走不到的組合時不算
 * （{@link unreachableStates}），可達快照列不出來時是檢查沒有完成。
 *
 * **結果**（〔推得：D312、D347、D360、D361、D368、D472、D483 (3)、D491 (1)、D505〕）：證明成立不報診斷（invariant 的證據層級升到證明）；證明層和抽樣找到的
 * 反例都是已知矛盾（`sampling.found` 寫是哪一種）；抽樣沒有反例時 invariant 的層級是抽樣通過；沒有完成是檢查沒有完成（D 級）；前提證明了永遠不成立時，invariant 是未完成
 * （`anchor.invariant_vacuous`，比照 `property.vacuous`），兩個 `effect` 的比對不報（這個結果永遠不會被選到，`outcome-selection.ts` 另外報，D531）。讀到的決策表輸出每個輸入都有值、
 * 只是分析超過預算寫不出是哪個時，反例可能不是真的，改報檢查沒有完成。
 * 操作後讀到的公式除以 0、超出宣告的範圍或讀到沒有的值時，那組輸入求不出 invariant 成不成立：性質的證明不把它當反例，所以另外問一次（{@link withValues}），有這種輸入時是檢查沒有完成，
 * 不是證明成立（D495 (1)、D539）。操作前就求不出值的輸入不在前提裡，照舊由公式自己報；沒有「操作前就滿足」這個前提時（只讀這一次呼叫的參數、讀到回傳的名詞）一樣要問，操作沒有改到讀的值也問。
 *
 * **不證的情況**（層級維持例子一致；報 `anchor.invariant_not_checked`，未完成，寫明原因和怎麼改，D530，最後兩種除外）：invariant 讀到這個結果 `changes` 或 `returns` 列了、卻沒有 `effect` 的名詞（「已表達、模型不可驗」）；讀到這個操作別的結果才回傳的名詞（這個結果之後沒有它的值，
 * 不能拿操作前的值來證）；讀到這個結果觸發或建立的
 * Lifecycle 的狀態（操作後的狀態不是名詞值的函數）；讀到的決策表輸出（遞移，包括由輸出算出的名詞）讀這個結果 `changes` 的名詞、這個操作回傳的名詞，或它觸發、建立的 Lifecycle，或名詞的定義算不出來（證明裡的輸出是操作前的值，
 * `effect` 之後不重算，D468）；讀到兩個 `effect` 已知不一致的名詞（`effect.conflict` 已經報了，D355 (3)）；操作的某個結果形狀不對（手改 Git，{@link outcomeRepaired}；A 級已經報了）。
 *
 * **回傳的名詞被操作前的運算式讀到**（condition、permission 或 `effect` 讀這個操作會回傳、沒有 `definedBy` 的名詞，validate 報 B 級）：操作前沒有那個值，前提和 `effect` 都說不清楚，一律是檢查沒有完成，不會證明成立，也不報矛盾。
 *
 * 結果依世界、Lifecycle 解析器快取。`cost` 是用掉的樣本數（和 `expression-sampling.ts` 相同）。
 */

export type ConclusionFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind; target?: string; missing?: string; unmatched?: string; sampling: SamplingDetail }>

/**
 * 成立的主張讀到系統挑的名詞時，成立的是哪些挑法（D524、D523）：`nouns` 是讀到的名詞；`rules`、`fresh` 是用來當前提的限制，都是空的時候挑什麼值都成立。`reach` 是證明成立、但每一組輸入是不是都有符合限制的
 * 值只抽樣過（結果因此降成抽樣，`counts` 是那次抽樣的）。
 */
export type PickPremise = Readonly<{ nouns: readonly string[]; rules: readonly Readonly<{ rule: string; predicate: string }>[]; fresh: readonly Readonly<{ noun: string; lists: readonly string[] }>[]; reach?: 'sampled' }>

/** 一次檢查的結果。 */
export type ConclusionVerdict =
	| Readonly<{ status: 'proved'; picks?: PickPremise }>
	/** `bounded`：操作前每份 list 最多幾筆的輸入全部查過了（限定大小，D496 (2)）。 */
	| Readonly<{ status: 'sampled'; counts: ExpressionSampleCounts; distinct?: number; exhausted?: true; bounded?: ExpressionBounded; picks?: PickPremise }>
	| Readonly<{ status: 'counterexample'; found: 'proof' | 'sample'; inputs: SampledInputs; followUp?: SampledInputs; minimal: boolean; pair?: readonly [EffectRef, EffectRef] }>
	/** `certain`：確定選到這個結果的情況查完了、沒有反例，沒有完成的只有求不出的部分（D495 (1)）。 */
	/** `settled`：檢查已經算完，只是分不出找到的反例走不走得到（D525），或檢查到的輸入太少（D529）。沒有的是真的沒算完：用完工作量、編譯不出來等（D527）。 */
	| Readonly<{ status: 'incomplete'; reason: string; certain?: true; settled?: true }>
	| Readonly<{ status: 'vacuous' }>
	/** 沒有證也沒有抽樣。`fix` 是怎麼改才查得到；沒有的是原因已經由別的診斷報了，這裡不再報（D530）。`unset` 是 `changes` 列了卻沒有 `effect` 的名詞：主張只看得到自己的操作，別的操作有沒有讓系統挑它，由報診斷的地方看（{@link changesFix}）。 */
	| Readonly<{ status: 'skipped'; reason: 'unverifiable' | 'state' | 'conflict'; detail: string; fix?: string; unset?: readonly string[] }>

export type EffectRef = Readonly<{ rule: string; effect: RuleEffect }>

/** 主張的一次證明和抽樣：結果和用掉的預算。 */
export type ConclusionCheck = Readonly<{ verdict: ConclusionVerdict; cost: number }>

/** 錨在這個操作、這個結果上的 `effect`（依 `world.rules()` 的順序）。 */
export function outcomeEffects(world: ExpressionWorld, operationId: string, outcomeId: string): readonly EffectRef[] {
	const found: EffectRef[] = []
	for (const entry of operationAnchoredRules(world, operationId)) {
		if (!entry.anchors.some(anchor => anchor.kind === 'effect' && anchor.outcome === outcomeId)) continue
		for (const effect of effectsOf(entry.data.expression)) if (effect.outcome === outcomeId) found.push({ rule: entry.rule, effect })
	}
	return found
}

function effectsOf(expression: unknown): readonly RuleEffect[] {
	if (!isRecord(expression) || !Array.isArray(expression.effects)) return []
	return expression.effects.flatMap((item, index) => isRecord(item) && typeof item.outcome === 'string' && isRecord(item.set) ? [{ index, path: `/expression/effects/${index}`, outcome: item.outcome, set: item.set }] : [])
}

// ---- 前提（D495 (1)）----

/**
 * 求不出的輸入和原因。`alone` 是 `predicate` 裡只和這個原因有關的條件，`within` 是拿掉這個原因之後剩下的條件（可能是這個結果、又不確定是它）。兩個都包含 `predicate` 的每一個輸入，
 * 所以其中一個已經沒有輸入時，`predicate` 也沒有（{@link proveProperty}）。
 */
export type Undecided = Readonly<{ predicate: unknown; why: string; alone?: unknown; within?: unknown }>

/**
 * 合成選到一個結果的情況寫成的 Predicate（存放的格式）：`certain` 是確定選到它的情況，那裡的反例是真的；`possible` 是可能選到它的情況（沒有答案的來源給什麼都算，讀到的
 * 決策表輸出求不出時是自由的值）；`open` 是求不出是不是選到它的情況和原因（D495 (1)），可能發生時沒有反例也是檢查沒有完成。`incomplete` 是操作本身解析不到。
 */
export type OutcomePremise = Readonly<{ status: 'complete'; certain: unknown; possible: unknown; open: readonly Undecided[] }> | Readonly<{ status: 'incomplete'; reason: string }>

const premiseCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<OutcomePremise>>>>()

/** 合成選到這個結果的情況（見檔頭「前提」）。 */
export function outcomePremise(world: ExpressionWorld, operationId: string, outcomeId: string, lifecycles: LifecycleDomainResolver): Promise<OutcomePremise> {
	let byResolver = premiseCache.get(world)
	if (!byResolver) premiseCache.set(world, byResolver = new WeakMap())
	let byOutcome = byResolver.get(lifecycles)
	if (!byOutcome) byResolver.set(lifecycles, byOutcome = new Map())
	const key = `${operationId}\u0000${outcomeId}`
	let found = byOutcome.get(key)
	if (!found) byOutcome.set(key, found = computePremise(world, operationId, outcomeId, lifecycles))
	return found
}

async function computePremise(world: ExpressionWorld, operationId: string, outcomeId: string, lifecycles: LifecycleDomainResolver): Promise<OutcomePremise> {
	const operation = world.operation(operationId)
	if (!operation) return { status: 'incomplete', reason: `the operation ${operationId} does not resolve` }
	return unreadPremise(world, operation) ?? premiseIn(world, operation, await compositionOf(world, operationId, lifecycles), outcomeId)
}

/** 前提讀不出來的操作（validate 另外報了原因）。 */
function unreadPremise(world: ExpressionWorld, operation: WorldOperation): Extract<OutcomePremise, { status: 'incomplete' }> | undefined {
	const returned = returnedReadByConditions(world, operation.id)
	if (returned.length > 0) return { status: 'incomplete', reason: `a condition or permission of the operation reads ${returned.map(noun => world.keyOf(noun) ?? noun).join(', ')}, which the operation returns and which has no value before it (validate reports it)` }
	const picked = returnedReadByConditions(world, operation.id, operationChoices(operation.outcomes))
	if (picked.length > 0) return { status: 'incomplete', reason: `a condition or permission of the operation reads ${picked.map(noun => world.keyOf(noun) ?? noun).join(', ')}, which the system picks only after an outcome is selected (validate reports it)` }
	// `events` 讀不懂（手改 Git，A 級已經報了）：哪些輸入會換成這個結果不知道。
	const broken = operation.outcomes.find(outcomeEventsRepaired)
	return broken ? { status: 'incomplete', reason: `the events of the outcome ${broken.key} cannot be read (validate reports it)` } : undefined
}

/**
 * 前提的一部分（{@link selectionParts}）：`given` 是 false 時不要求有來源給它，只看它前面的失敗都沒有給；`route` 不看結果的事件可不可用。`keep` 是留下的部分（`given` 時一定要包含給它的來源，`givers`）。都只會讓前提變寬，
 * 所以留下的部分已經沒有輸入時，整個前提也沒有。
 */
export type PremiseScope = Readonly<{ keep: ReadonlySet<number>; given: boolean; route: boolean }>
/** 前提的一個部分：一個來源，或一張表宣告不可能的組合（`infeasible`，和表的列分開）。`shown` 是訊息裡怎麼稱呼它，`rank` 是它可能給的失敗裡最前面的位置，宣告不可能的組合是 -1：給得越前面，擋住的結果越多。 */
export type SelectionPart = Readonly<{ shown: string; infeasible: boolean; rank: number }>
/**
 * `routed`：這個結果的前提看不看事件；`givers`：給它、或給它換掉的結果（`whenUnavailable`）的部分：失敗的結果是可能給它的來源，好幾個 `success` 是可能給其中一個的來源。
 * `replaces`：它換掉的結果。
 */
export type SelectionParts = Readonly<{ parts: readonly SelectionPart[]; routed: (outcome: string) => boolean; givers: (outcome: string) => readonly number[]; replaces: (outcome: string) => boolean; premise: (outcome: string, scope?: PremiseScope) => Extract<OutcomePremise, { status: 'complete' }> }>

/** 選到一個操作的每個結果的前提，可以只留一部分（找出為什麼選不到時用，`outcome-selection.ts`）；讀不出來時是原因。 */
export async function selectionParts(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<SelectionParts | Extract<OutcomePremise, { status: 'incomplete' }>> {
	const operation = world.operation(operationId)
	if (!operation) return { status: 'incomplete', reason: `the operation ${operationId} does not resolve` }
	const unread = unreadPremise(world, operation)
	if (unread) return unread
	const composition = await compositionOf(world, operationId, lifecycles)
	const { sources, declared } = composition
	const successes = operation.outcomes.filter(outcome => outcome.kind === 'success').map(outcome => outcome.id)
	const may = (source: ComposedSource, id: string) => source.possible === 'any' || source.possible.has(id)
	const parts: readonly SelectionPart[] = [
		...sources.map(({ shown, possible }) => ({ shown, infeasible: false, rank: possible === 'any' ? operation.outcomes.length : operation.outcomes.findIndex(outcome => outcome.kind === 'failure' && possible.has(outcome.id)) })),
		...declared.map(({ shown }) => ({ shown, infeasible: true, rank: -1 })),
	]
	const routes: RouteCache = new Map()
	const starts = new Map(operation.outcomes.map(outcome => [outcome.id, operation.outcomes.filter(start => start.source !== 'environment' && replacementsFrom(operation, [start.id]).has(outcome.id))]))
	const givers = new Map([...starts].map(([outcome, from]) => {
		const given = new Set(from.flatMap(start => start.kind === 'failure' ? [start.id] : successes.length > 1 ? successes : []))
		return [outcome, sources.flatMap((source, index) => [...given].some(id => may(source, id)) ? [index] : [])]
	}))
	/** 表的列分析時已經扣掉宣告不可能的組合。留下列而不留下宣告時，那些組合裡表給什麼不知道。 */
	const undeclared = (source: ComposedSource, index: number, keep: ReadonlySet<number>): ComposedSource => {
		const at = declared.findIndex((item, position) => item.source === index && !keep.has(sources.length + position))
		if (at < 0) return source
		return { ...source, undecided: { predicate: anyOf([source.undecided?.predicate ?? FALSE, notOf(declared[at]!.predicate)]), why: source.undecided?.why ?? `${source.shown} declares some combinations infeasible` } }
	}
	return {
		parts,
		routed: outcome => operation.outcomes.some(item => (item.events ?? []).length > 0 && (item.id === outcome || replacementsFrom(operation, [item.id]).has(outcome))),
		givers: outcome => givers.get(outcome) ?? [],
		replaces: outcome => (starts.get(outcome) ?? []).some(start => start.id !== outcome),
		premise: (outcome, scope) => {
			if (!scope) return premiseIn(world, operation, composition, outcome, { given: true, route: true }, routes)
			const kept = declared.filter((_, index) => scope.keep.has(sources.length + index))
			return premiseIn(world, operation, { ...composition, sources: sources.flatMap((source, index) => scope.keep.has(index) ? [undeclared(source, index, scope.keep)] : []), declared: kept, feasible: allOf(kept.map(item => item.predicate)) }, outcome, scope, routes)
		},
	}
}

type RouteCache = Map<string, RouteSelection | undefined>

/** 從 `start` 換到 `target` 的情況；換不到時沒有。 */
function routeTo(world: ExpressionWorld, operation: WorldOperation, start: StoredOutcome, target: string, routes: RouteCache): RouteSelection | undefined {
	const key = `${start.id}\u0000${target}`
	if (!routes.has(key)) routes.set(key, replacementsFrom(operation, [start.id]).has(target) ? selectionFrom(world, operation, start, target) : undefined)
	return routes.get(key)
}

function premiseIn(world: ExpressionWorld, operation: WorldOperation, composition: Composition, outcomeId: string, { given, route: routed }: Omit<PremiseScope, 'keep'> = { given: true, route: true }, routes: RouteCache = new Map()): Extract<OutcomePremise, { status: 'complete' }> {
	const keyOf = (id: string) => operation.outcomes.find(outcome => outcome.id === id)?.key ?? id
	// 外部系統決定的結果，不知道表宣告了哪些組合不可能時（D517），換過來的路也不算確定；其他結果不受影響。
	const blind = composition.unlisted.length > 0 && operation.outcomes.find(outcome => outcome.id === outcomeId)?.source === 'environment'
	const certain: unknown[] = []
	const possible: unknown[] = []
	const open: Undecided[] = []
	for (const start of operation.outcomes) {
		const reached = routeTo(world, operation, start, outcomeId, routes)
		if (reached === undefined) continue
		const chosen = selectionOf(operation, composition, start, given)
		const selection: Selection = blind ? { certain: FALSE, possible: chosen.possible, undecided: composition.unlisted } : chosen
		if (selection.possible === FALSE) continue
		const route: RouteSelection = routed ? reached : { state: TRUE }
		if (route.state !== undefined) {
			certain.push(allOf([selection.certain, route.state]))
			possible.push(allOf([selection.possible, route.state]))
			const where = `and the outcome ${keyOf(outcomeId)} may be selected there${start.id === outcomeId ? '' : ` (${start.key} replaced by it)`}`
			for (const part of selection.undecided) open.push({ predicate: allOf([selection.possible, route.state, part.predicate]), alone: part.predicate, within: allOf([selection.possible, route.state]), why: `${part.why}, ${where} (D463 (3), D495 (1))` })
		}
		if (route.open !== undefined) open.push({ predicate: allOf([selection.possible, route.open.predicate]), alone: route.open.predicate, why: route.open.why })
	}
	// 確定選到的輸入，不管別條路求不求得出都是它。
	const settled = anyOf(certain)
	return { status: 'complete', certain: settled, possible: anyOf(possible), open: open.map(part => ({ ...part, predicate: allOf([part.predicate, notOf(settled)]), ...(part.within === undefined ? {} : { within: allOf([part.within, notOf(settled)]) }) })) }
}

/**
 * 一個操作的合成（D463 (3)）：每個來源（{@link operationOutcomeSources}）給每個結果的條件（`gives`）、可能給的結果和沒有答案的輸入（`undecided`：表的缺口和矛盾、讀到的值
 * 求不出、整張表不合法），以及不會發生的組合。只有文字的錨點（`optional`）給不給都可能，投影掉。`partition` 是一張分析完的表：每個可能的輸入落在一個結果的列、缺口或矛盾裡，
 * 所以不在 `unread` 裡時，落在一個結果的列就是表給那個結果。`declared` 是不在每張表宣告不可能的組合裡（{@link declaredPossible}；`source` 是那張表的來源），`feasible` 是全部的，`unlisted` 是讀不出宣告了什麼的表（只影響外部系統決定的結果，D517）。`unread` 是讀到的值求不出、或規則互相矛盾的輸入（矛盾的可能是別的輸出，那裡照樣落在一個結果的列裡）。`shown` 是訊息裡怎麼稱呼它。
 */
type ComposedSource = Readonly<{ shown: string; possible: ReadonlySet<string> | 'any'; gives: ReadonlyMap<string, unknown>; optional?: string; undecided?: Undecided; partition?: Readonly<{ unread: unknown }> }>
type Composition = Readonly<{ sources: readonly ComposedSource[]; declared: readonly Readonly<{ shown: string; source: number; predicate: unknown }>[]; feasible: unknown; unlisted: readonly Undecided[] }>
/** 選到一個結果的條件：確定的、可能的（沒有答案的來源給什麼都算），和求不出的部分。 */
type Selection = Readonly<{ certain: unknown; possible: unknown; undecided: readonly Undecided[] }>

const compositions = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<Composition>>>>()

/** 一個操作的 {@link Composition}（依世界、Lifecycle 解析器快取，每個結果共用）。 */
function compositionOf(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<Composition> {
	let byResolver = compositions.get(world)
	if (!byResolver) compositions.set(world, byResolver = new WeakMap())
	let byOperation = byResolver.get(lifecycles)
	if (!byOperation) byResolver.set(lifecycles, byOperation = new Map())
	let found = byOperation.get(operationId)
	if (!found) byOperation.set(operationId, found = computeComposition(world, operationId, lifecycles))
	return found
}

async function computeComposition(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<Composition> {
	const sources: ComposedSource[] = []
	const declared: Readonly<{ shown: string; source: number; predicate: unknown }>[] = []
	const unlisted: Undecided[] = []
	for (const source of await operationOutcomeSources(world, operationId, lifecycles)) {
		const { possible } = source
		if (source.kind === 'anchor') {
			const dangling = `an anchor of the Rule ${source.rule} gives an outcome this operation does not have (validate reports it)`
			if (source.predicate === undefined) {
				sources.push({ shown: 'an anchor with text only', possible, gives: new Map(), ...(source.outcome === undefined ? { undecided: { predicate: TRUE, why: dangling } } : { optional: source.outcome }) })
				continue
			}
			const named = `the Predicate ${world.keyOf(source.predicate) ?? source.predicate}`
			// 求不出值時不能算成立，也不能算不成立：先問求不求得出，前提才不會因為求到它而整個求不出、那些輸入默默不見（D495 (1)）。
			const defined = definedSource(world, { predicate: source.predicate })
			const fails = allOf([defined, notOf({ predicate: source.predicate })])
			const read = withoutValue(defined, `${named} of the Rule ${source.rule}`, await undecidedIn(world, referencesOf({ holds: { predicate: source.predicate } }), lifecycles))
			const undecided = source.outcome === undefined ? { predicate: anyOf([fails, ...(read === undefined ? [] : [read.predicate])]), why: dangling } : read
			sources.push({ shown: named, possible, gives: new Map(source.outcome === undefined ? [] : [[source.outcome, fails]]), ...(undecided === undefined ? {} : { undecided }) })
			continue
		}
		const shown = `the decision table ${source.table}`
		if (source.problem !== undefined) {
			if (source.unlisted) unlisted.push({ predicate: TRUE, why: `${shown} ${source.problem}, so which combinations it declares infeasible is not known` })
			sources.push({ shown, possible, gives: new Map(), undecided: { predicate: TRUE, why: `${shown} ${source.problem}` } })
			continue
		}
		const defined = columnsDefined(world, source.columns.values())
		const region = (boxes: StoredRegion) => allOf([defined, regionPredicate(source.columns, boxes)])
		const read = withoutValue(defined, `a value that ${shown} reads`, await undecidedIn(world, columnReferences([...source.columns.values()].map(column => column.source), source.rule), lifecycles))
		const own = anyOf([region(source.gaps), region(source.contradictions)])
		const undecided = own === FALSE ? read : { predicate: anyOf([own, ...(read === undefined ? [] : [read.predicate])]), why: [`${shown} ${noSingleAnswer(source.gaps, source.contradictions)}`, ...(read === undefined ? [] : [read.why])].join('; ') }
		const gives = new Map<string, unknown>()
		for (const row of source.rows) gives.set(row.outcome, anyOf([gives.get(row.outcome) ?? FALSE, region(row.boxes)]))
		sources.push({ shown, possible, gives, partition: { unread: anyOf([read?.predicate ?? FALSE, region(source.contradictions)]) }, ...(undecided === undefined ? {} : { undecided }) })
		const possibleInputs = await declaredPossible(world, source, lifecycles)
		if (possibleInputs !== TRUE) declared.push({ shown, source: sources.length - 1, predicate: possibleInputs })
	}
	return { sources, declared, feasible: allOf(declared.map(item => item.predicate)), unlisted }
}

/**
 * 輸入不在這張表宣告不可能的組合裡（每個結果都用，D379、D517）。只看宣告的組合自己寫的欄：別的欄求不出值時，組合照樣不可能；它自己的欄求不出值時，輸入不在組合裡。看同樣幾欄的組合一起寫，
 * 求不求得出只問一次。
 */
async function declaredPossible(world: ExpressionWorld, source: Extract<OutcomeSource, { kind: 'table' }>, lifecycles: LifecycleDomainResolver): Promise<unknown> {
	const groups = new Map<string, StoredRegion[number][]>()
	for (const box of source.infeasible) {
		const key = Object.keys(box).sort().join(' ')
		groups.set(key, [...groups.get(key) ?? [], box])
	}
	const declared: unknown[] = []
	for (const boxes of groups.values()) {
		const columns = new Map([...source.columns].filter(([id]) => Object.hasOwn(boxes[0]!, id)))
		const unread = await undecidedIn(world, columnReferences([...columns.values()].map(column => column.source), source.rule), lifecycles)
		declared.push(allOf([columnsDefined(world, columns.values()), unread === undefined ? TRUE : notOf(unread.predicate), regionPredicate(columns, boxes)]))
	}
	return notOf(anyOf(declared))
}

/** 表的每一欄都求得出值的條件（可以不給的欄沒有值也算）：公式欄、Predicate 欄和由它們算出的名詞。 */
function columnsDefined(world: ExpressionWorld, columns: Iterable<ColumnSource>): unknown {
	return allOf([...columns].flatMap(({ source }) => source.kind === 'noun' || source.kind === 'formula' || source.kind === 'predicate' ? [definedSource(world, { [source.kind]: source.target })] : []))
}

/** 加上求不出值的輸入（`defined` 不成立）：讀到沒有的值、除以 0、取第一筆時並列，或公式的值超出宣告的範圍（D495 (1)、D498 (1)、(2)）。 */
export function withoutValue(defined: unknown, what: string, read: Undecided | undefined): Undecided | undefined {
	if (defined === TRUE) return read
	return { predicate: anyOf([notOf(defined), ...(read === undefined ? [] : [read.predicate])]), why: [`${what} may have no answer for some inputs (it uses a value that is not given, divides by zero, takes the first of several items that come first together, or leaves its declared range)`, ...(read === undefined ? [] : [read.why])].join('; ') }
}

const noSingleAnswer = (gaps: StoredRegion, contradictions: StoredRegion) => `has no single answer for some inputs (${[...(gaps.length > 0 ? ['no rule answers them'] : []), ...(contradictions.length > 0 ? ['its rules contradict each other'] : [])].join('; ')})`

/**
 * 合成選到一個結果的條件（換結果之前；D463 (3)），和例子列的合成同一套規則：有來源給失敗的結果時取 `outcomes` 順序最前面的；沒有答案的來源可能給更前面的失敗時求不出，只可能給
 * 後面的、或同一個（別的來源已經確定給了）時不影響。都沒有失敗時是唯一的 `success`，好幾個 `success` 時是表決定的那一個：沒有表決定、決定不同的，或有一張可能給 `success` 的表
 * 沒有答案時求不出。外部決定的結果不看表給什麼，只排除表宣告不可能的組合（D517）。`given` 是 false 時不看有沒有來源給它（{@link PremiseScope}）。
 */
function selectionOf(operation: WorldOperation, composition: Composition, outcome: StoredOutcome, given = true): Selection {
	if (outcome.source === 'environment') return { certain: composition.unlisted.length > 0 ? FALSE : composition.feasible, possible: composition.feasible, undecided: composition.unlisted }
	const order = new Map(operation.outcomes.map((item, index) => [item.id, index]))
	const successes = operation.outcomes.filter(item => item.kind === 'success').map(item => item.id)
	const earlier = new Set(operation.outcomes.filter(item => item.kind === 'failure' && (outcome.kind === 'success' || order.get(item.id)! < order.get(outcome.id)!)).map(item => item.id))
	const may = (source: ComposedSource, wanted: ReadonlySet<string>) => source.possible === 'any' || [...wanted].some(id => (source.possible as ReadonlySet<string>).has(id))
	const gives = (source: ComposedSource, wanted: Iterable<string>) => anyOf([...wanted].map(id => source.gives.get(id) ?? FALSE))
	const all = new Set(operation.outcomes.map(item => item.id))
	/**
	 * 來源確定不給 `wanted` 裡的任何一個（有答案而且是別的）；不可能給它們時一定成立。分析完的表寫成「落在給別的結果的列裡」，和「有答案，而且不在給它們的列裡」是同一組輸入
	 * （`partition`），但不必否定每一列：否定的列要逐列分情況，表一大證明就做不完。
	 */
	const avoids = (source: ComposedSource, wanted: ReadonlySet<string>): unknown => {
		if (!may(source, wanted)) return TRUE
		if (source.partition && source.possible !== 'any') return allOf([gives(source, [...all].filter(id => !wanted.has(id))), notOf(source.partition.unread)])
		return allOf([notOf(gives(source, wanted)), source.undecided === undefined ? TRUE : notOf(source.undecided.predicate)])
	}
	/** 來源確定給 `id`（只有文字的錨點給不給都可能，當成給）。 */
	const surely = (source: ComposedSource, id: string): unknown => source.optional === id ? TRUE : allOf([gives(source, [id]), source.partition ? notOf(source.partition.unread) : source.undecided === undefined ? TRUE : notOf(source.undecided.predicate)])
	/** 來源沒有答案、又可能給 `wanted`。 */
	const unanswered = (source: ComposedSource, wanted: ReadonlySet<string>): unknown => source.undecided !== undefined && may(source, wanted) ? source.undecided.predicate : FALSE
	const certain: unknown[] = [composition.feasible]
	const possible: unknown[] = [composition.feasible]
	const relevant = new Set<Undecided>()
	const note = (source: ComposedSource, wanted: ReadonlySet<string>) => {
		if (source.undecided !== undefined && may(source, wanted)) relevant.add(source.undecided)
	}
	for (const source of composition.sources) {
		note(source, earlier)
		certain.push(avoids(source, earlier))
		possible.push(anyOf([avoids(source, earlier), unanswered(source, earlier)]))
	}
	if (given && outcome.kind === 'failure') {
		const own = new Set([outcome.id])
		for (const source of composition.sources) note(source, own)
		certain.push(anyOf(composition.sources.map(source => surely(source, outcome.id))))
		possible.push(anyOf(composition.sources.flatMap(source => [surely(source, outcome.id), unanswered(source, own)])))
	}
	else if (given && outcome.kind === 'success' && successes.length > 1) {
		const every = new Set(successes)
		for (const source of composition.sources) note(source, every)
		// 表確定決定這個 `success`：有表給它，可能給 `success` 的表都有答案、而且沒有給別的。
		certain.push(anyOf(composition.sources.map(source => surely(source, outcome.id))), ...composition.sources.map(source => avoids(source, new Set(successes.filter(id => id !== outcome.id)))), ...composition.sources.map(source => notOf(unanswered(source, every))))
		// 可能是它：有表給它、有可能給 `success` 的表沒有答案、沒有表給任何 `success`，或好幾張表給別的、而且彼此不同。
		const others = successes.filter(id => id !== outcome.id).map(id => anyOf(composition.sources.map(source => surely(source, id))))
		possible.push(anyOf([
			...composition.sources.flatMap(source => [surely(source, outcome.id), unanswered(source, every)]),
			allOf(composition.sources.map(source => avoids(source, every))),
			...others.flatMap((left, at) => others.slice(at + 1).map(right => allOf([left, right]))),
		]))
	}
	const undecided = [...relevant, ...(given && outcome.kind === 'success' && successes.length > 1 ? undecidedSuccess(operation, composition, surely) : [])]
	return { certain: allOf(certain), possible: allOf(possible), undecided }
}

/**
 * 好幾個 `success` 時，來源都有答案、也沒有給失敗，卻還是不知道是哪一個 `success` 的輸入（來源沒有答案的輸入由各自的 `undecided` 說明）。只看決定 `success` 的表，不必加上別的條件去證：
 * 條件讀清單或相乘時證明做不完，明明決定得出來也會變成檢查沒有完成。
 *
 * 分析完的表的每個輸入落在一個結果的列、缺口或矛盾裡（{@link ComposedSource} 的 `partition`）。所以沒有給失敗時，有答案的表一定給一個 `success`：
 * - 一張表：就是它給的那個，沒有剩下的輸入。
 * - 好幾張：剩下的是兩張給的不同的輸入，每一對各問一次。
 * - 沒有這種表，或另外有錨點給 `success`、有來源給的結果不是這個操作的（這兩種 validate 都另外報錯）：全部的輸入。
 */
function undecidedSuccess(operation: WorldOperation, { sources }: Composition, surely: (source: ComposedSource, id: string) => unknown): readonly Undecided[] {
	const successes = operation.outcomes.filter(outcome => outcome.kind === 'success')
	const deciding = sources.filter(source => source.possible !== 'any' && successes.some(({ id }) => (source.possible as ReadonlySet<string>).has(id)))
	const tables = deciding.filter(source => source.partition)
	if (tables.length === 0) {
		return [{ predicate: TRUE, why: `no decision table decides between the success outcomes ${successes.map(outcome => outcome.key).join(', ')} (give one condition or permission Rule of the operation a decision table with an output { outcome: true } whose rules give each of them)` }]
	}
	// 分析不了的表的 `undecided` 是全部的輸入，已經包含在內。
	const stray = deciding.find(source => !source.partition && (source.gives.size > 0 || source.optional !== undefined))
	if (stray) return [{ predicate: TRUE, why: `${stray.shown} is anchored with a success outcome, so it may decide another one than ${tables.map(table => table.shown).join(', ')} (an anchor names the failure outcome given when it does not hold)` }]
	const unknown = sources.find(source => source.possible === 'any')
	if (unknown) return [{ predicate: TRUE, why: `${unknown.shown} gives an outcome this operation does not have (validate reports it)` }]
	return tables.flatMap((left, at) => tables.slice(at + 1).flatMap((right): readonly Undecided[] => {
		const differ = anyOf(successes.flatMap(one => successes.flatMap(other => one.id === other.id ? [] : [allOf([surely(left, one.id), surely(right, other.id)])])))
		return differ === FALSE ? [] : [{ predicate: differ, why: `${left.shown} and ${right.shown} give different success outcomes for some inputs (decide between them in one table, and write what the other one checks as a condition or permission with a Predicate and a failure outcome)` }]
	}))
}

/** 好幾份 Lifecycle 的快照類別組合起來最多幾種（超過時換結果的部分求不出，檢查沒有完成）。 */
const MAX_SNAPSHOT_COMBINATIONS = 256

/** 一份 Lifecycle 的可達快照照「每個結果的事件從這裡依序走到哪裡停下」分成的一類。 */
type SnapshotClass = Readonly<{ rows: readonly number[]; stops: ReadonlyMap<string, number> }>

type CompleteReach = Extract<LifecycleReach, { status: 'complete' }>

/**
 * 決策表選到 `start` 時，哪些操作之前的快照確定變成 `target`（D463 (3)、D493 (2)、D494）：`state` 是那些快照寫成的狀態條件（`{ state, in }`；全部可達的快照時永遠成立，沒有
 * 這種快照時沒有），`open` 是求不出是不是變成 `target` 的快照和原因。
 *
 * 換結果的規則和例子列共用 {@link resolveUnavailable}：`start` 的事件照 D494 依序判斷（同一份 Lifecycle 照 `events` 的順序走；`creates` 這份 Lifecycle 時從初始狀態，
 * D493 (3)），都可用時是 `start`；有不可用的照 D493 (2) 換成 `whenUnavailable` 裡在 `outcomes` 順序最前面的，換成的結果再照同一條規則判斷。
 *
 * 每個 `start` 各自判斷，只看它照 `whenUnavailable` 走得到的結果的 Lifecycle。所以一個 `start` 求不出（Lifecycle 讀不到、組合太多）不影響別的 `start` 確定的部分，也不影響
 * 走不到的 `target`。
 *
 * 求不出的部分照 D495 (1) 是檢查沒有完成，但只在 `target` 可能真的是選到的那個時（`resolveUnavailable` 的 `among`）：循環上的結果、最後那個缺 `whenUnavailable` 的
 * 結果；已經確定換掉的結果不算（D493 (2)）。
 */
type RouteSelection = Readonly<{ state?: unknown; open?: Undecided }>

function selectionFrom(world: ExpressionWorld, operation: WorldOperation, start: StoredOutcome, target: string): RouteSelection {
	const keyOf = (id: string) => operation.outcomes.find(outcome => outcome.id === id)?.key ?? id
	const shownLifecycle = (id: string) => world.keyOf(id) ?? id
	const related = replacementsFrom(operation, [start.id])
	const relevant = operation.outcomes.filter(outcome => related.has(outcome.id))
	const eventsOn = (outcome: StoredOutcome, lifecycleId: string) => (outcome.events ?? []).filter(event => event.lifecycleId === lifecycleId).map(event => event.event)
	const reaches = new Map<string, CompleteReach>()
	/** 可達的快照列不出來的 Lifecycle：上面的事件可不可用定不下來。 */
	const unreadable = new Map<string, string>()
	for (const lifecycleId of new Set(relevant.flatMap(outcome => (outcome.events ?? []).map(event => event.lifecycleId)))) {
		const entry = world.lifecycle(lifecycleId)
		if (!entry?.model || entry.deleted) {
			unreadable.set(lifecycleId, `the Lifecycle ${lifecycleId} that an outcome triggers does not resolve or is deleted`)
			continue
		}
		const reach = lifecycleReach(entry.model)
		if (reach.status === 'complete') reaches.set(lifecycleId, reach)
		else unreadable.set(lifecycleId, `the reachable states of the Lifecycle ${shownLifecycle(lifecycleId)} ${reach.status === 'incomplete' ? 'go over the check budget' : 'cannot be listed (the model does not compile)'}`)
	}

	// 沒有換結果就是 `target`：它的事件依序都可用。各份 Lifecycle 各自判斷，不必列快照的組合。
	const kept = start.id === target ? keptStates(world, start, reaches) : undefined

	// 從操作之前的快照判斷的 Lifecycle（有結果觸發它、而且不是由那個結果建立的）：可達的快照照每個結果停下的位置分類。
	const stateful = [...reaches.keys()].filter(lifecycleId => relevant.some(outcome => outcome.creates !== lifecycleId && eventsOn(outcome, lifecycleId).length > 0)).sort()
	const classes = new Map<string, readonly SnapshotClass[]>()
	let combinations = 1
	for (const lifecycleId of stateful) {
		const reach = reaches.get(lifecycleId)!
		const byStops = new Map<string, { rows: number[]; stops: Map<string, number> }>()
		for (const at of reach.rows.keys()) {
			const stops = new Map<string, number>()
			for (const outcome of relevant) if (outcome.creates !== lifecycleId && eventsOn(outcome, lifecycleId).length > 0) stops.set(outcome.id, firstUnavailable(reach, at, eventsOn(outcome, lifecycleId)))
			const key = JSON.stringify([...stops])
			const entry = byStops.get(key)
			if (entry) entry.rows.push(at)
			else byStops.set(key, { rows: [at], stops })
		}
		classes.set(lifecycleId, [...byStops.values()])
		combinations *= byStops.size
		if (combinations > MAX_SNAPSHOT_COMBINATIONS) {
			const reason = `the Lifecycles the outcomes trigger have more than ${MAX_SNAPSHOT_COMBINATIONS} combinations of snapshots that decide differently whether the outcome ${keyOf(target)} is selected`
			if (!kept) return { open: { predicate: TRUE, why: reason } }
			// `target` 自己的事件都有換成的結果、換掉之後又回不來時，其他快照確定不是它。
			const events = start.events ?? []
			const settled = events.every(event => event.whenUnavailable !== undefined && operation.outcomes.some(outcome => outcome.id === event.whenUnavailable) && !unreadable.has(event.lifecycleId))
				&& !replacementsFrom(operation, events.flatMap(event => event.whenUnavailable ?? [])).has(target)
			return settled ? kept : { ...kept, open: kept.open ?? { predicate: TRUE, why: reason } }
		}
	}

	const eventName = (event: StoredOutcomeEvent) => `the event ${event.event} of the Lifecycle ${shownLifecycle(event.lifecycleId)}`
	const picked: number[][] = []
	const unresolved: number[][] = []
	const combination: number[] = []
	let why: string | undefined
	const visit = (depth: number): void => {
		if (depth < stateful.length) {
			for (const at of classes.get(stateful[depth]!)!.keys()) {
				combination[depth] = at
				visit(depth + 1)
			}
			return
		}
		const stopOf = (outcome: StoredOutcome, lifecycleId: string): number => outcome.creates === lifecycleId
			? firstUnavailable(reaches.get(lifecycleId)!, 0, eventsOn(outcome, lifecycleId))
			: classes.get(lifecycleId)![combination[stateful.indexOf(lifecycleId)]!]!.stops.get(outcome.id)!
		// 這個快照組合上每個事件可不可用（D494：同一份 Lifecycle 走到第一個不可用的就停，後面的沒有快照可以判斷）。
		const availability = (outcome: StoredOutcome): readonly EventAvailability[] => {
			const events = outcome.events ?? []
			return events.map((event, position): EventAvailability => {
				const unknown = unreadable.get(event.lifecycleId)
				if (unknown !== undefined) return { status: 'unknown', reason: unknown }
				const step = events.slice(0, position).filter(item => item.lifecycleId === event.lifecycleId).length
				const stop = stopOf(outcome, event.lifecycleId)
				return { status: step < stop ? 'available' : step === stop ? 'unavailable' : 'notReached' }
			})
		}
		const resolved = resolveUnavailable(operation, start.id, availability, eventName)
		if ('id' in resolved) {
			if (resolved.id === target) picked.push([...combination])
		}
		else if (resolved.among.includes(target)) {
			unresolved.push([...combination])
			why ??= `which outcome is selected cannot be resolved in some states before the operation (${resolved.reason}), and the outcome ${keyOf(target)} may be the one selected (D493 (2), D495 (1))`
		}
	}
	visit(0)
	/** 一組快照組合寫成的狀態條件；寫不出時是原因。 */
	const statesOf = (choices: readonly (readonly number[])[]): Readonly<{ state: unknown }> | Readonly<{ reason: string }> => {
		if (choices.length === combinations) return { state: TRUE }
		const options: unknown[] = []
		for (const choice of choices) {
			const parts: unknown[] = []
			for (const [depth, lifecycleId] of stateful.entries()) {
				const predicate = snapshotPredicate(world, lifecycleId, reaches.get(lifecycleId)!, classes.get(lifecycleId)![choice[depth]!]!.rows)
				if (typeof predicate === 'string') return { reason: predicate }
				parts.push(predicate)
			}
			options.push(allOf(parts))
		}
		return { state: anyOf(options) }
	}
	const blocked = why === undefined ? undefined : statesOf(unresolved)
	const unsolved = blocked === undefined ? {} : { open: { predicate: 'state' in blocked ? blocked.state : TRUE, why: why! } }
	if (kept) return { ...kept, ...unsolved }
	if (picked.length === 0) return unsolved
	const found = statesOf(picked)
	return 'state' in found ? { state: found.state, ...unsolved } : { open: { predicate: TRUE, why: found.reason } }
}

/** 一個結果的事件在哪些操作之前的快照依序都可用（D494；它 `creates` 的 Lifecycle 從初始狀態判斷，D493 (3)）。有事件的 Lifecycle 讀不到時沒有確定的快照。 */
function keptStates(world: ExpressionWorld, outcome: StoredOutcome, reaches: ReadonlyMap<string, CompleteReach>): RouteSelection {
	const parts: unknown[] = []
	for (const lifecycleId of [...new Set((outcome.events ?? []).map(event => event.lifecycleId))].sort()) {
		const reach = reaches.get(lifecycleId)
		if (!reach) return {}
		const events = (outcome.events ?? []).filter(event => event.lifecycleId === lifecycleId).map(event => event.event)
		const available = (at: number) => firstUnavailable(reach, at, events) === events.length
		if (outcome.creates === lifecycleId) {
			if (!available(0)) return {}
			continue
		}
		const rows = [...reach.rows.keys()].filter(available)
		if (rows.length === 0) return {}
		const predicate = snapshotPredicate(world, lifecycleId, reach, rows)
		if (typeof predicate === 'string') return { open: { predicate: TRUE, why: predicate } }
		parts.push(predicate)
	}
	return { state: allOf(parts) }
}

/**
 * 一份 Lifecycle 的一組可達快照寫成的狀態條件（`{ state, in }`）：全部的快照是永遠成立；只有一個 member 時是一個 `{ state, in }`，好幾個 member 時是每個快照
 * 各個 member 的狀態都相同；可達的快照超過 {@link MAX_SNAPSHOT_COMBINATIONS} 個時只列分得開這一組和其他快照的 member（事件讀到的那幾個），免得條件超過定義的大小上限，
 * 還是太多時寫不出，回傳原因。模型只有 FSM 和組合，每個快照的 member 都一樣（不變量）；不一樣時寫不出精確的條件，回傳原因，只是防禦，現在的模型走不到。
 */
function snapshotPredicate(world: ExpressionWorld, lifecycleId: string, reach: Extract<LifecycleReach, { status: 'complete' }>, rows: readonly number[]): unknown {
	if (rows.length === reach.rows.length) return TRUE
	const membersOf = (at: number) => reach.rows[at]!.states.map(item => JSON.stringify(item.member ?? [])).sort().join('|')
	const members = membersOf(0)
	if (reach.rows.some((_, at) => membersOf(at) !== members)) return `the Lifecycle ${world.keyOf(lifecycleId) ?? lifecycleId} has members that are not active in every snapshot, so the snapshots that select the outcome cannot be written as state conditions`
	const variable = (member: readonly string[] | undefined) => ({ lifecycleId, ...(member && member.length > 0 ? { member } : {}) })
	const first = reach.rows[rows[0]!]!.states
	if (first.length === 1) return { state: variable(first[0]!.member), in: [...new Set(rows.map(at => reach.rows[at]!.states[0]!.state))] }
	let kept = [...first.keys()]
	const statesOn = (at: number, members: readonly number[]) => JSON.stringify(members.map(member => reach.rows[at]!.states.find(item => sameMember(item.member, first[member]!.member))!.state))
	if (reach.rows.length > MAX_SNAPSHOT_COMBINATIONS) {
		const inside = new Set(rows)
		const separates = (members: readonly number[]) => {
			const wanted = new Set(rows.map(at => statesOn(at, members)))
			return !reach.rows.some((_, at) => !inside.has(at) && wanted.has(statesOn(at, members)))
		}
		for (const member of first.keys()) if (separates(kept.filter(item => item !== member))) kept = kept.filter(item => item !== member)
	}
	const tuples = new Map(rows.map(at => [statesOn(at, kept), at]))
	if (tuples.size > MAX_SNAPSHOT_COMBINATIONS) return `more than ${MAX_SNAPSHOT_COMBINATIONS} snapshots of the Lifecycle ${world.keyOf(lifecycleId) ?? lifecycleId} select the outcome, so they cannot be written as state conditions`
	const options = [...tuples.values()].map(at => allOf(kept.map(member => ({ state: variable(first[member]!.member), in: [reach.rows[at]!.states.find(item => sameMember(item.member, first[member]!.member))!.state] }))))
	return anyOf(options)
}

/** 一欄讀什麼和它的型別（決定結果的表和讀到的表共用）。 */
type ColumnSource = Readonly<{ source: Readonly<{ kind: string; target: string; member?: readonly string[] }>; type: ValueType }>

/** 區域（好幾個方塊）寫成 Predicate：不受限的方塊是永遠成立，沒有方塊時是永遠不成立。 */
function regionPredicate(columns: ReadonlyMap<string, ColumnSource>, region: StoredRegion): unknown {
	return anyOf(region.map(box => allOf(Object.entries(box).map(([name, cell]) => cellPredicate(columns.get(name)!, cell)))))
}

/** 一格寫成 Predicate。 */
function cellPredicate(column: ColumnSource, cell: StoredCell): unknown {
	const source = column.source
	const conditions: readonly StoredCondition[] = Array.isArray(cell) ? cell : [cell as StoredCondition]
	if (source.kind === 'lifecycle') {
		const states = conditions.filter((item): item is string => typeof item === 'string')
		return { state: { lifecycleId: source.target, ...(source.member && source.member.length > 0 ? { member: source.member } : {}) }, in: states }
	}
	if (source.kind === 'predicate') {
		const options = conditions.filter((item): item is boolean => typeof item === 'boolean')
		if (options.includes(true) && options.includes(false)) return TRUE
		return options[0] === false ? { op: 'not', args: [{ predicate: source.target }] } : { predicate: source.target }
	}
	const node = source.kind === 'formula' ? { formula: source.target } : source.kind === 'output' ? { output: source.target } : { noun: source.target }
	// 可以不給的來源（D498 (1)）：沒有值時單一的值和區間都不成立，不是求不出值，所以先問有沒有。
	const optional = 'optional' in column.type && column.type.optional === true
	const given = { op: 'isPresent', args: [node] }
	const values = conditions.filter((item): item is Exclude<StoredCondition, StoredAbsence> => !isAbsence(item))
	return anyOf([
		...conditions.filter(isAbsence).map(item => optional ? item.absent ? notOf(given) : given : item.absent ? FALSE : TRUE),
		...(optional && values.length > 0 ? [allOf([given, anyOf(values.map(item => conditionPredicate(node, column.type, item)))])] : values.map(item => conditionPredicate(node, column.type, item))),
	])
}

function conditionPredicate(node: unknown, type: ValueType, condition: Exclude<StoredCondition, StoredAbsence>): unknown {
	if (typeof condition === 'boolean') return { op: 'eq', args: [node, { literal: { type: 'boolean', value: condition } }] }
	if (typeof condition === 'string') {
		if (type.type === 'enum') return { op: 'eq', args: [node, { literal: { type: 'enum', value: condition } }] }
		return { op: 'eq', args: [node, numericLiteral(type, condition)] }
	}
	const interval: StoredInterval = condition
	const parts = (['gt', 'gte', 'lt', 'lte'] as const).flatMap(op => interval[op] === undefined ? [] : [{ op, args: [node, numericLiteral(type, interval[op]!)] }])
	return allOf(parts)
}

function numericLiteral(type: ValueType, value: string): unknown {
	const numeric = type as Readonly<{ type: string; currency?: string; unit?: unknown }>
	return { literal: { type: numeric.type, value, ...(numeric.currency === undefined ? {} : { currency: numeric.currency }), ...(numeric.unit === undefined ? {} : { unit: numeric.unit }) } }
}

// ---- 決策表的輸出（D468）----

const tableChecks = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<DecisionTableCheck | undefined>>>>()

/** 一張表的檢查（validate 通過、引用解析得到時；依世界、Lifecycle 解析器快取）。 */
function tableCheck(world: ExpressionWorld, table: WorldDecisionTable, lifecycles: LifecycleDomainResolver): Promise<DecisionTableCheck | undefined> {
	let byResolver = tableChecks.get(world)
	if (!byResolver) tableChecks.set(world, byResolver = new WeakMap())
	let byTable = byResolver.get(lifecycles)
	if (!byTable) byResolver.set(lifecycles, byTable = new Map())
	let found = byTable.get(table.id)
	if (!found) {
		const rule = world.rule(table.rule)
		found = !rule || table.deleted || validateDecisionTable(table.table, '', localDefinitionTypes(rule.data.expression)).length > 0
			? Promise.resolve(undefined)
			: checkDecisionTable(table.table as unknown as StoredDecisionTable, { world, lifecycles, rule: table.rule }, '/decisionTable')
		byTable.set(table.id, found)
	}
	return found
}

/**
 * 一個決策表輸出在證明裡怎麼寫（D468「下游用算出來的值」）：
 * - `constraint`：輸出是一個變數，它是 v 時輸入在表決定 v 的區域裡（每個 v 一個選項，任一成立），或在表沒有單一答案的區域（`undecided`）裡。宣告成 `infeasible` 的
 *   組合不會發生，兩邊都不在。區域是表的精確分析（方塊代數）；表讀的定義、Lifecycle 照同樣的寫法，讀另一張表的輸出時由呼叫端再加那個輸出的條件。
 * - `undecided`：表沒有單一答案的輸入（缺口，和互相矛盾的規則）和欄讀到的值求不出的輸入，那裡輸出求不出（D495 (1)）；`why` 是原因。表不合法、有操作欄（只在受測的操作裡有值）、在循環上，
 *   或分析沒有完成、有沒有缺口和矛盾不知道（或知道有、列不出在哪裡）時是全部的輸入，沒有 `constraint`。
 * - `free`：分析超過預算、但知道表沒有缺口也沒有矛盾：每個輸入都有值，只是寫不出是哪個，輸出當成自由的值（證明成立照樣成立，反例可能不是真的）。
 * - `values`：表決定得出的每一個值（編譯後的寫法），重放時逐一試（{@link replayOnce}）；寫不出來時沒有。
 */
type OutputFacts = Readonly<{ constraint?: unknown; undecided?: unknown; why?: string; free?: string; values?: readonly (string | boolean)[] }>

async function outputFacts(world: ExpressionWorld, outputId: string, lifecycles: LifecycleDomainResolver): Promise<OutputFacts> {
	const output = worldOutputs(world).get(outputId)
	const shown = `the decision table of the output ${outputName(world, outputId)}`
	const check = output ? await tableCheck(world, output.table, lifecycles) : undefined
	const type = check?.compiled?.outputs.find(item => item.id === outputId)?.type
	const analysis = check?.analysis
	if (!output || !check?.compiled || !type || !analysis) return { undecided: TRUE, why: `${shown} is not valid or was deleted (validate reports it), so the output has no value` }
	if (definitionGraph(world).cycles.some(cycle => cycle.nodes.some(node => node.kind === 'table' && node.id === output.table.id))) return { undecided: TRUE, why: `${shown} depends on itself (validate reports it), so the output has no value` }
	if (check.compiled.columns.some(column => column.kind === 'operation')) return { undecided: TRUE, why: `${shown} has an operation column, which has a value only for the operation under test` }
	const groups = analysis.outputs?.[outputId]
	if (analysis.status !== 'complete' || !groups) {
		const reason = `the analysis of ${shown} did not finish`
		return analysis.gap.exists === false && analysis.contradiction.exists === false ? { free: reason } : { undecided: TRUE, why: `${reason}, and it has or may have inputs without a single answer` }
	}
	const inputs = new Map((check.compiled.table.inputs as readonly Readonly<{ id: string; source: Readonly<{ member?: readonly string[] }> }>[]).map(column => [column.id, column.source.member]))
	const columns = new Map<string, ColumnSource>(check.compiled.columns.map((column) => {
		const member = inputs.get(column.id)
		return [column.id, { source: { kind: column.kind, target: column.target, ...(member ? { member } : {}) }, type: column.type }]
	}))
	const defined = columnsDefined(world, columns.values())
	const region = (boxes: StoredRegion) => regionPredicate(columns, boxes)
	const gaps = analysis.gaps ?? []
	const contradicted = (analysis.contradictions ?? []).flatMap(group => group.region)
	// 欄讀到的值求不出時先停在這裡，後面的區域才不會求到它。
	const unanswered = withoutValue(defined, `a value that ${shown} reads`, gaps.length + contradicted.length === 0 ? undefined : { predicate: region([...gaps, ...contradicted]), why: `${shown} ${noSingleAnswer(gaps, contradicted)}` })
	const undecided = unanswered?.predicate
	const options = [
		...(defined === TRUE ? [] : [notOf(defined)]),
		...groups.filter(group => group.values.length === 1).map(group => allOf([conditionPredicate({ output: outputId }, type, group.values[0]!), region(group.region)])),
		...(undecided === undefined ? [] : [undecided]),
	]
	const values = [...new Set(groups.filter(group => group.values.length === 1).map(({ values: [value] }) => type.type === 'enum' && typeof value === 'string' ? lifecycleCompiledName(value) : value as string | boolean))]
	return { constraint: anyOf(options), values, ...(unanswered === undefined ? {} : { undecided, why: unanswered.why }) }
}

/**
 * 一組引用在哪些輸入上求不出（D495 (1)）：讀到的決策表輸出（遞移：上游的表、由輸出算出的名詞）有任何一個沒有單一答案，或讀到定義算不出來的名詞。都求得出時是
 * undefined。照求值的規則（`examples-check.ts`）：讀到的值有一個求不出，整個 Predicate 或運算式就求不出，不看 `if`、`any` 會不會用到它。
 */
export async function undecidedIn(world: ExpressionWorld, references: readonly ExpressionReference[], lifecycles: LifecycleDomainResolver): Promise<Undecided | undefined> {
	const reads = outputsRead(world, references)
	if ('reason' in reads) return { predicate: TRUE, why: reads.reason }
	const parts: unknown[] = []
	let why: string | undefined
	for (const id of [...reads.outputs].sort()) {
		const facts = await outputFacts(world, id, lifecycles)
		if (facts.undecided === undefined) continue
		parts.push(facts.undecided)
		why ??= facts.why
	}
	return why === undefined ? undefined : { predicate: anyOf(parts), why }
}

// ---- 證明（D361）----

const PROPERTY_NAME = 'operationConclusion'
const ASSUME_NAME = 'operationConclusionAssume'

/** 問什麼：性質成不成立；或求 `holds` 會不會讀到沒有的值（`given`，D498 (1)）、會不會並列（`settled`，D498 (2)），前提求不出值的輸入不算。`own` 是只問 `holds` 自己直接讀到的、自己寫的。`fits`、`linked` 不看 `holds`，問 `followUp` 算出的值合不合型別、`noun` 的 ref 指不指得到（D519，`effect-results.ts`）；`only` 是只做一半：`proof` 只證明，證不出來時不抽樣；`witness` 只抽樣找一組檢查得到的輸入，找到就回 `proved`（另外已經知道沒有反例時用）。`defined` 問前提成立時 `followUp` 和 `holds` 是不是都求得出值（{@link StoredConclusionProperty} 的 `everywhere`）。 */
export type ConclusionClaim = 'property' | Readonly<{ kind: 'defined'; parts?: UndefinedParts }> | Readonly<{ kind: 'given' | 'settled'; own: boolean }> | Readonly<{ kind: 'fits'; only?: 'proof' | 'witness' }> | Readonly<{ kind: 'linked'; noun: string; only?: 'proof' | 'witness' }>
/** 問 `fits`、`linked` 時：`invalid` 是反例裡不合法的地方和原因，`unreached` 是證明了沒有輸入檢查得到（值都求不出來等；抽樣沒有碰到的不算），`unwritten`（不管問什麼）是內容本身有錯、寫不成定義（validate 另外報）。`unmet` 是證不出來，抽樣也沒有一組輸入滿足前提（不分問什麼）。 */
export type InvalidPlace = Readonly<{ invalid?: string; unreached?: true; unwritten?: true; unmet?: true }>
/** 問 `defined` 時：反例為什麼求不出值，和是不是另外有人報（{@link undefinedElsewhere}）。 */
type UndefinedPlace = Readonly<{ undefinedBy?: string; elsewhere?: UndefinedElsewhere }>
/** 每一組輸入都要求得出值（{@link withValues}）：`unshown` 是訊息裡不寫的名詞；`others` 是 `followUp` 看不出求不求得出的 `effect`，一個一個另外問。 */
type Everywhere = Readonly<{ unshown: readonly string[]; others: readonly Readonly<{ noun: string; asks: Pick<StoredConclusionProperty, 'followUp' | 'holds'> }>[] }>
/** 問會不會讀到沒有的值時：反例裡讀到它的公式或 Predicate（`holds` 自己讀到時沒有）和沒有給的名詞或欄位；沒有找到、但別的失敗擋著時 `unsettled` 是原因。 */
type AbsentPlace = Readonly<{ owner?: string; unsettled?: string } & MissingValue>

/**
 * `sourceOnly`：只屬於這一次呼叫的參數（{@link callOnly}）。`moved`：這個結果會改、但 `followUp` 沒有寫的名詞（{@link refsLeftBehind}）。`alongside`：其中有 ref 相連、知道怎麼改的，它們的改法：
 * 確認有輸入檢查得到時一起看。`given`：性質沒有讀、但要在輸入裡的名詞。`everywhere`：每一組輸入的 `followUp` 和 `holds` 都要求得出值才算成立（{@link withValues}）。
 */
export type StoredConclusionProperty = Readonly<{ assume?: unknown; followUp?: Readonly<Record<string, unknown>>; sourceOnly?: readonly string[]; holds: unknown; moved?: readonly string[]; alongside?: Readonly<Record<string, unknown>>; given?: readonly string[]; everywhere?: Everywhere }>

/** 性質怎麼從操作前的值算出操作後的。 */
const changeOf = ({ followUp, sourceOnly = [] }: StoredConclusionProperty): Pick<StoredConclusionProperty, 'followUp' | 'sourceOnly'> => followUp ? { followUp, sourceOnly } : {}

export function referencesOf(property: StoredConclusionProperty): readonly ExpressionReference[] {
	const references: ExpressionReference[] = (property.given ?? []).map(target => ({ path: '/given', kind: 'noun', target, definition: PROPERTY_NAME, whole: true }))
	walkProperty(property, '', { definition: PROPERTY_NAME, references })
	return references
}

/** 讀到的 Lifecycle 狀態變數只取可達的狀態（D355）：每個變數一個 `{ state, in }`；可達快照列不出來、或那個 member 在某些快照沒有狀態時不限制。 */
function reachableRestrictions(world: ExpressionWorld, closure: Closure): readonly unknown[] {
	const found: unknown[] = []
	for (const variable of [...closure.states.values()].sort((a, b) => a.input < b.input ? -1 : a.input > b.input ? 1 : 0)) {
		const model = world.lifecycle(variable.lifecycleId)?.model
		if (!model) continue
		const reach: LifecycleReach = lifecycleReach(model)
		if (reach.status !== 'complete') continue
		const states = new Set<string>()
		let partial = false
		for (const row of reach.rows) {
			const state = row.states.find(item => sameMember(item.member, variable.member))?.state
			if (state === undefined) partial = true
			else states.add(state)
		}
		if (partial || states.size === 0 || states.size === variable.states.length) continue
		found.push({ state: { lifecycleId: variable.lifecycleId, ...(variable.member ? { member: variable.member } : {}) }, in: variable.states.filter(state => states.has(state)) })
	}
	return found
}

const sameMember = (left: readonly string[] | undefined, right: readonly string[] | undefined) => (left ?? []).length === (right ?? []).length && (left ?? []).every((item, at) => item === right![at])

/**
 * 反例裡的 Lifecycle 狀態是不是真的走得到（D355）：同一份 Lifecycle 讀到的每個 member 的狀態要在同一個可達的快照裡。{@link reachableRestrictions} 逐個 member 限制，
 * 好幾個 member 時會留下走不到的組合。走得到時是 undefined；走不到時 `joint` 是把那份 Lifecycle 限制在可達組合的條件（組合太多時沒有）；可達快照列不出來時
 * 不知道是不是真的（`unlisted`），也沒有 `joint`。
 */
function unreachableStates(world: ExpressionWorld, closure: Closure, inputs: Readonly<Record<string, unknown>>): Readonly<{ reason: string; joint?: unknown; unlisted?: true }> | undefined {
	const byLifecycle = new Map<string, StateVariable[]>()
	for (const variable of closure.states.values()) byLifecycle.set(variable.lifecycleId, [...byLifecycle.get(variable.lifecycleId) ?? [], variable])
	for (const [lifecycleId, variables] of [...byLifecycle].sort(([a], [b]) => a < b ? -1 : 1)) {
		const model = world.lifecycle(lifecycleId)?.model
		const reach: LifecycleReach = model ? lifecycleReach(model) : { status: 'invalid' }
		const shown = world.keyOf(lifecycleId) ?? lifecycleId
		if (reach.status !== 'complete') return { unlisted: true, reason: `the reachable states of the Lifecycle ${shown} ${reach.status === 'incomplete' ? 'go over the check budget' : 'cannot be listed (the model does not compile)'}, so the counterexample found may be in a state the Lifecycle never reaches (D355)` }
		const stateIn = (states: CompleteReach['rows'][number]['states'], variable: StateVariable) => states.find(item => sameMember(item.member, variable.member))?.state
		if (reach.rows.some(row => variables.every(variable => stateIn(row.states, variable) !== undefined && lifecycleCompiledName(stateIn(row.states, variable)!) === inputs[variable.name]))) continue
		const tuples = new Map<string, unknown>()
		for (const row of reach.rows) {
			const states = variables.map(variable => stateIn(row.states, variable))
			tuples.set(JSON.stringify(states), allOf(variables.flatMap((variable, at) => states[at] === undefined ? [] : [{ state: { lifecycleId, ...(variable.member ? { member: variable.member } : {}) }, in: [states[at]] }])))
		}
		const options = [...tuples.values()]
		const reason = `the counterexample found is in a combination of states the Lifecycle ${shown} never reaches, and it has more than ${MAX_SNAPSHOT_COMBINATIONS} reachable combinations (D355)`
		return options.length > MAX_SNAPSHOT_COMBINATIONS ? { reason } : { reason, joint: options.length === 1 ? options[0] : { op: 'any', args: options } }
	}
	return undefined
}

/**
 * 證明和抽樣一個性質（存放的格式）在前提下成不成立。有些輸入求不出（D495 (1)）：合成求不出是不是這個結果（{@link OutcomePremise} 的 `open`），或性質讀到的決策表輸出沒有單一
 * 答案（{@link undecidedIn}；`reads` 是性質沒有寫、但也要求得出的引用）。`claim` 是問性質成不成立，或 `followUp` 算出的值合不合法。
 * - 先查確定的部分（確定選到這個結果、性質讀到的值都求得出）：那裡的反例是真的（D464 (2)「算得出」不同的值）。
 * - 性質寫了 `everywhere` 時，再問這些輸入在操作後求不求得出值（{@link withValues}）。
 * - 沒有反例時，求不出的部分可能發生就是檢查沒有完成，不算證明，也不算前提永遠不成立；`certain` 是確定的部分查完、沒有反例。證明得出那些輸入不會發生時，照確定的部分的結果。
 */
export async function proveProperty(world: ExpressionWorld, premise: Extract<OutcomePremise, { status: 'complete' }>, property: StoredConclusionProperty, lifecycles: LifecycleDomainResolver, reads: readonly ExpressionReference[] = [], replay?: ExpressionInputs, asked: ConclusionClaim = 'property'): Promise<ConclusionCheck & InvalidPlace> {
	const claim = await undecidedIn(world, [...referencesOf(property), ...reads], lifecycles)
	const inside = allOf([premise.certain, claim === undefined ? TRUE : notOf(claim.predicate)])
	const first = await checkClaim(world, inside, property, lifecycles, reads, asked, replay)
	if (first.verdict.status === 'counterexample') return first
	const { everywhere } = property
	const checked = replay || asked !== 'property' || !everywhere
		? first
		: await withValues(world, first, everywhere, [
				() => checkClaim(world, inside, property, lifecycles, reads, { kind: 'defined' }),
				...everywhere.others.map(({ noun, asks }) => () => checkClaim(world, inside, { ...(property.assume === undefined ? {} : { assume: property.assume }), ...changeOf({ ...property, followUp: undefined, ...asks }), holds: asks.holds }, lifecycles, reads, { kind: 'defined', parts: otherParts(world.keyOf(noun) ?? noun) })),
			])
	if (replay) {
		if (checked.verdict.status !== 'vacuous') return checked
		// 確定的部分不包括這組輸入：落在求不出的部分時不知道成不成立。
		for (const predicate of [...premise.open.map(part => part.predicate), ...(claim === undefined ? [] : [allOf([premise.possible, claim.predicate])])]) {
			const outside = await checkClaim(world, predicate, { ...(property.assume === undefined ? {} : { assume: property.assume }), holds: FALSE }, lifecycles, reads, 'property', replay)
			if (outside.verdict.status !== 'vacuous') return { ...checked, verdict: NOT_REPLAYED }
		}
		return checked
	}
	let cost = checked.cost
	const settledInputs = new Map<string, 'none' | 'some' | 'unsettled'>()
	/** 在這個前提和性質的 `assume` 之下有沒有輸入：問「永遠不成立」的反例。證明得出沒有時是 `none`，找到一組時是 `some`。同樣的問題（好幾個原因的 `within` 相同）只問一次。 */
	const inputsOf = async (given: unknown, assume = property.assume): Promise<'none' | 'some' | 'unsettled'> => {
		if (given === FALSE) return 'none'
		const key = JSON.stringify([given, assume ?? TRUE])
		const known = settledInputs.get(key)
		if (known) return known
		const found = await checkClaim(world, given, { ...(assume === undefined ? {} : { assume }), holds: FALSE }, lifecycles, reads)
		cost += found.cost
		const answer = found.verdict.status === 'vacuous' || found.verdict.status === 'proved' ? 'none' : found.verdict.status === 'counterexample' ? 'some' : 'unsettled'
		settledInputs.set(key, answer)
		return answer
	}
	/**
	 * 求不出的部分有沒有輸入。加上 `assume` 和別的條件之後證不出來時（例如它們讀清單），再拿掉 `assume`、只看原因、只拿掉原因各問一次：條件比較少，輸入只會比較多，所以那裡沒有輸入時這裡也沒有。
	 * 反過來不成立，這樣找到的輸入不算。
	 */
	const undecidedInputs = async ({ predicate, alone, within }: Undecided): Promise<'none' | 'some' | 'unsettled'> => {
		const found = await inputsOf(predicate)
		if (found !== 'unsettled') return found
		if (property.assume !== undefined && await inputsOf(predicate, TRUE) === 'none') return 'none'
		if (alone !== undefined && alone !== TRUE && await inputsOf(alone, TRUE) === 'none') return 'none'
		return within !== undefined && await inputsOf(within) === 'none' ? 'none' : 'unsettled'
	}
	const undecided = [...premise.open, ...(claim === undefined ? [] : [{ predicate: allOf([premise.possible, claim.predicate]), why: `${claim.why}, and the check covers some of those inputs (D468, D495 (1))` }])]
	for (const part of undecided) {
		const inputs = await undecidedInputs(part)
		if (inputs === 'none') continue
		const why = inputs === 'some' ? part.why : `${part.why}; whether there is any such input could not be settled`
		if (checked.verdict.status === 'incomplete') return { verdict: { status: 'incomplete', reason: `${why}; and for the other inputs, ${checked.verdict.reason}`, ...(checked.verdict.settled ? { certain: true } : {}) }, cost }
		return { verdict: { status: 'incomplete', reason: why, certain: true }, cost }
	}
	// 讀到同一份 Lifecycle 好幾個 member 時，前提可能只在走不到的組合上成立（{@link unreachableStates}）：那時前提永遠不成立，不是證明成立。
	const read = [...closureOf(world, [], referencesOf({ holds: allOf([inside, property.assume ?? TRUE]) })).states.values()].map(variable => variable.lifecycleId)
	if (checked.verdict.status !== 'vacuous' && checked.verdict.status !== 'incomplete' && new Set(read).size < read.length && await inputsOf(inside) === 'none') return { verdict: { status: 'vacuous' }, cost }
	return { ...checked, cost }
}

/**
 * 性質的證明說的是「求得出值時成立」：公式除以 0、超出宣告的範圍時沒有值，那組輸入不會是反例。公式宣告的範圍也因此可以直接用，操作後每一組都求不出值時照樣證得出來。所以沒有反例時另外問操作後
 * 是不是都求得出（`asks`，前提相同）。好幾個 `effect` 改同一個名詞時，性質只用其中一個；一致性另外比，但是只比兩個都求得出的輸入，所以其他的也一個一個問：有一個求不出，這個結果就沒有答案。每一個問題：
 * - 找到求不出的輸入：求得出的部分查完了，那些輸入求不出，是檢查沒有完成（D495 (1)）。
 * - 沒有任何輸入符合前提（證明層看不出來，但每一種都看過）：前提永遠不成立。
 * - 證不出來、抽樣也沒有找到：只是抽樣通過，不能說證明了（D360）。原本就是抽樣通過的，檢查到的樣本都求得出值，樣本數不變。
 *
 * 沒有完成的都帶 `settled`：求得出的部分沒有反例，比 merge 新造成的矛盾時算查完了，和以前標成證明、抽樣通過時相同（D529、D539）。
 */
export async function withValues<Check extends ConclusionCheck>(world: ExpressionWorld, first: Check, { unshown }: Pick<Everywhere, 'unshown'>, asks: readonly (() => Promise<ConclusionCheck & UndefinedPlace>)[]): Promise<Check> {
	if (first.verdict.status !== 'proved' && first.verdict.status !== 'sampled') return first
	let kept: Extract<ConclusionVerdict, { status: 'proved' | 'sampled' }> = first.verdict
	let cost = first.cost
	let unsettled: string | undefined
	for (const ask of asks) {
		const values = await ask()
		const found = values.verdict
		cost += values.cost
		if (found.status === 'counterexample') return { ...first, cost, verdict: { status: 'incomplete', certain: true, settled: true, reason: `no counterexample was found where it has a value, but it has no value after the outcome for ${show(world, shownInputs(found.inputs, unshown))}: ${values.undefinedBy ?? 'evaluation fails there'}. ${VALUE_FIX}` } }
		if (found.status === 'vacuous') return { ...first, cost, verdict: found }
		if (found.status === 'incomplete') unsettled ??= found.reason
		else if (found.status === 'sampled') kept = kept.status === 'sampled' ? weaker(kept, found) : found
	}
	if (unsettled === undefined) return { ...first, cost, verdict: kept }
	if (first.verdict.status === 'proved') return { ...first, cost, verdict: { status: 'incomplete', certain: true, settled: true, reason: `no counterexample was found where it has a value, but whether it always has one after the outcome was not settled: ${unsettled}` } }
	const { bounded: _bounded, ...sampled } = kept as Extract<ConclusionVerdict, { status: 'sampled' }>
	void _bounded
	return { ...first, cost, verdict: sampled }
}

/** 操作後求不出值時怎麼改。 */
const VALUE_FIX = 'Refuse such inputs with a condition when the requirement does, or give the calculation a value there (D495 (1), D539)'

/**
 * 證明和抽樣一個性質：前提，加上讀到的決策表輸出照表算（{@link outputFacts}，遞移；由輸出算出的名詞等於那個輸出，{@link computedNouns}）和可達狀態的限制。
 * 有輸出的條件寫不出時輸出是自由的變數：證明成立照樣成立，反例卻可能不是真的，回報成檢查沒有完成（D464 (2)「算得出」不同的值）。`reads` 是性質沒有寫、但讀到的輸出也要照表
 * 算的引用（宣告成 `infeasible` 的組合不會發生）。
 */
export async function checkClaim(world: ExpressionWorld, premise: unknown, property: StoredConclusionProperty, lifecycles: LifecycleDomainResolver, reads: readonly ExpressionReference[] = [], claim: ConclusionClaim = 'property', replay?: ExpressionInputs, limits?: ProofCheckLimits): Promise<ConclusionCheck & AbsentPlace & InvalidPlace & UndefinedPlace> {
	const given = [premise, property.assume ?? TRUE]
	const constraints: unknown[] = []
	const covered = new Set<string>()
	const answers = new Map<string, OutputFacts['values']>()
	const outputNouns = new Map<string, string>()
	let loose: string | undefined
	let closure: Closure
	for (;;) {
		const assume = allOf([...given, ...constraints])
		closure = closureOf(world, [], [...referencesOf({ ...property, assume }), ...reads])
		if (closure.problems.length > 0) return { verdict: { status: 'incomplete', reason: 'a reference of the premise, the effects or the Predicate does not resolve, or the type of a formula they read is not valid (validate reports it)' }, cost: 0, unwritten: true }
		const computed = computedNouns(world, closure)
		const nouns = [...computed.outputs].filter(([noun]) => !covered.has(noun))
		const added = [...closure.outputs].filter(id => !covered.has(id)).sort()
		if (nouns.length === 0 && added.length === 0) break
		for (const [noun, output] of nouns) {
			covered.add(noun)
			outputNouns.set(noun, output)
			constraints.push({ op: 'eq', args: [{ noun }, { output }] })
		}
		for (const id of added) {
			covered.add(id)
			const facts = await outputFacts(world, id, lifecycles)
			answers.set(id, facts.values)
			if (facts.free !== undefined) loose ??= facts.free
			if (facts.constraint !== undefined) constraints.push(facts.constraint)
		}
	}
	const base = [...given, ...constraints, ...reachableRestrictions(world, closure)]
	if (replay) return { verdict: replayOnce(world, base, property, replay, answers, outputNouns, claim), cost: 1 }
	const joints: unknown[] = []
	let cost = 0
	for (;;) {
		const attempt = checkOnce(world, [...base, ...joints], property, claim, limits)
		cost += attempt.cost
		if (attempt.verdict.status !== 'counterexample' || !attempt.raw) return { verdict: attempt.verdict, cost, ...(attempt.unsettled === undefined ? {} : { unsettled: attempt.unsettled }), ...(attempt.unreached ? { unreached: true } : {}), ...(attempt.unwritten ? { unwritten: true } : {}), ...(attempt.unmet ? { unmet: true } : {}) }
		if (loose !== undefined) return { verdict: { status: 'incomplete', reason: `${loose}, so the counterexample found treats that value as free and may not be real (D468)` }, cost }
		// 每份 Lifecycle 最多加一次可達組合的條件，加了之後反例不會再落在它走不到的組合。
		const unreachable = unreachableStates(world, attempt.closure, attempt.raw)
		if (!unreachable) return { verdict: attempt.verdict, cost, ...(attempt.owner === undefined ? {} : { owner: attempt.owner }), ...missingOf(attempt), ...(attempt.invalid === undefined ? {} : { invalid: attempt.invalid }), ...(attempt.undefinedBy === undefined ? {} : { undefinedBy: attempt.undefinedBy }), ...(attempt.elsewhere === undefined ? {} : { elsewhere: attempt.elsewhere }) }
		if (unreachable.joint === undefined || joints.length >= attempt.closure.states.size) return { verdict: { status: 'incomplete', reason: unreachable.reason }, cost }
		joints.push(unreachable.joint)
	}
}

/** 給的輸入在這份內容上：也讓主張不成立（`broken`）、成立（`holds`，包括那裡不會發生）、算完了但分不出走不走得到（`undecidable`，D525、D527），或重放不出來（`unknown`：不合法、讀到別的名詞、求不出值）。 */
export type ReplayOutcome = 'broken' | 'holds' | 'undecidable' | 'unknown'

/** 重放時，讀到的決策表輸出最多試幾種組合；更多時算重放不出來。 */
const MAX_REPLAY_OUTPUTS = 256
const elsewhereOf = (elsewhere: UndefinedElsewhere | undefined): Pick<UndefinedPlace, 'elsewhere'> => elsewhere ? { elsewhere } : {}
/** 一筆 `effect` 自己寫的運算在訊息裡的說法。 */
const EFFECT_PARTS: UndefinedParts = { self: 'it', change: () => 'it' }
/** 操作後求不出值的地方在訊息裡的說法。 */
const AFTER_PARTS: UndefinedParts = { self: 'the Predicate', change: noun => `the effect on ${noun}` }
/** 同上，好幾個 `effect` 改同一個名詞時另外問的那一個。 */
const otherParts = (noun: string): UndefinedParts => ({ self: `another effect on ${noun}`, change: () => `another effect on ${noun}` })

const NOT_REPLAYED: ConclusionVerdict = { status: 'incomplete', reason: 'the given inputs cannot be evaluated here' }

export const replayOutcome = ({ verdict }: ConclusionCheck): ReplayOutcome => verdict.status === 'counterexample' ? 'broken' : verdict.status === 'proved' || verdict.status === 'vacuous' ? 'holds' : verdict.status === 'incomplete' && verdict.settled ? 'undecidable' : 'unknown'

/**
 * 在一組前提下，給的輸入（另一份內容上的反例，`replay.ts`）是不是也讓性質不成立。決策表的輸出不照給的值：那是另一份內容的表決定的。`answers` 是這份內容的表可能給的值，每一種都試；
 * 前提裡有輸出和輸入的關係，只有表真的決定的那一種成立。由輸出算出的名詞（`outputNouns`）跟著它。狀態要在走得到的組合裡。這組輸入之下前提和性質都成立時是
 * `proved`，前提不成立（或狀態確定走不到）時是 `vacuous`，算不出來、或不知道狀態走不走得到時是 {@link NOT_REPLAYED}。
 */
function replayOnce(world: ExpressionWorld, premises: readonly unknown[], property: StoredConclusionProperty, given: ExpressionInputs, answers: ReadonlyMap<string, OutputFacts['values']>, outputNouns: ReadonlyMap<string, string>, claim: ConclusionClaim): ConclusionVerdict {
	const stored: StoredConclusionProperty = { assume: allOf(premises), ...changeOf(property), holds: property.holds }
	const closure = closureOf(world, [], referencesOf({ ...stored, given: property.given ?? [] }))
	const followUpClaim = resultClaim(claim)
	const { result, definition } = compileDefinitions(world, closure, undefined, { properties: { [PROPERTY_NAME]: stored } })
	if (!result.valid) return NOT_REPLAYED
	let attempts: readonly Readonly<Record<string, unknown>>[] = [given]
	for (const [output, values] of answers) {
		if (!values || attempts.length * values.length > MAX_REPLAY_OUTPUTS) return NOT_REPLAYED
		const names = [output, ...[...outputNouns].filter(([, source]) => source === output).map(([noun]) => noun)].map(lifecycleCompiledName)
		attempts = attempts.flatMap(inputs => values.map(value => ({ ...inputs, ...Object.fromEntries(names.map(name => [name, value])) })))
	}
	let known = attempts.length > 0
	for (const attempt of attempts) {
		const inputs = declaredInputs(definition, attempt as ExpressionInputs)
		const evaluated = followUpClaim ? evaluateExpressionFollowUp(result.data, followUpClaim, inputs) : evaluateExpressionProperty(result.data, PROPERTY_NAME, inputs)
		if (!evaluated.success || evaluated.outcome === 'discarded' || evaluated.outcome === 'failed') known = false
		// 前提成立的那一種輸出就是表決定的，其他的不用再試。
		else if (evaluated.outcome === 'holds') return { status: 'proved' }
		else if (evaluated.outcome === 'violated') {
			const unreachable = unreachableStates(world, closure, inputs)
			if (!unreachable) return { status: 'counterexample', found: 'sample', inputs: inputsBack(world, inputs), minimal: false }
			if (unreachable.unlisted) known = false
		}
	}
	return known ? { status: 'vacuous' } : NOT_REPLAYED
}

/** 問 `followUp` 算出的值合不合法時（D519），給 bedrock 的主張。 */
function resultClaim(claim: ConclusionClaim): ExpressionFollowUpClaim | undefined {
	if (claim === 'property' || claim.kind === 'defined') return undefined
	return claim.kind === 'fits' ? { kind: 'fits', property: PROPERTY_NAME } : claim.kind === 'linked' ? { kind: 'linked', property: PROPERTY_NAME, noun: lifecycleCompiledName(claim.noun) } : undefined
}

/** 操作後不合法的地方和原因（D519），用名詞和欄位的 `key` 寫。 */
function invalidAt(world: ExpressionWorld, diagnostic: ExpressionDiagnostic | undefined): InvalidPlace {
	if (!diagnostic) return {}
	const keyOf = (id: string) => world.keyOf(id) ?? world.fieldOf(id)?.key ?? id
	// `['properties', <性質>, 'followUp', <名詞>, …]`；`record` 裡面的位置多一層 `record`，不寫出來。
	const place = diagnostic.path.slice(3).flatMap((step, at) => {
		if (typeof step === 'number') return [`[${step}]`]
		const id = lifecycleElementIdOfName(step)
		return id === undefined ? [] : [`${at === 0 ? '' : '.'}${keyOf(id)}`]
	}).join('')
	const message = shownMessage(world, diagnostic.message).replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gu, id => world.enumValue(id)?.value ?? keyOf(id))
	// 整個名詞的值不合法時只有名詞的名稱，訊息已經寫了。
	return { invalid: diagnostic.path.length > 4 ? `${place}: ${message}` : message }
}

/**
 * 在一組前提（都要成立）下證明和抽樣一次；`raw` 是反例的輸入（編譯後的名稱）。
 */
function checkOnce(world: ExpressionWorld, premises: readonly unknown[], property: StoredConclusionProperty, claim: ConclusionClaim, limits?: ProofCheckLimits): Readonly<{ verdict: ConclusionVerdict; cost: number; closure: Closure; raw?: Readonly<Record<string, unknown>> }> & AbsentPlace & InvalidPlace & UndefinedPlace {
	const assume = allOf(premises)
	const stored: StoredConclusionProperty = { ...(assume === TRUE ? {} : { assume }), ...changeOf(property), holds: property.holds }
	const closure = closureOf(world, [], referencesOf({ ...stored, given: property.given ?? [] }))
	const asked = resultClaim(claim)
	const valued = claim !== 'property' && claim.kind === 'defined'
	const definedness = claim !== 'property' && (claim.kind === 'given' || claim.kind === 'settled') ? claim : undefined
	const compiled = compileDefinitions(world, closure, undefined, definedness ? { predicates: { [PROPERTY_NAME]: property.holds, [ASSUME_NAME]: assume } } : { properties: { [PROPERTY_NAME]: stored } })
	if (!compiled.result.valid) {
		const diagnostic = compiled.result.diagnostics[0]
		return { closure, verdict: { status: 'incomplete', reason: `the check does not compile (${diagnostic ? `${diagnostic.code}: ${shownMessage(world, diagnostic.message)}` : 'unknown'})` }, cost: 0, ...(diagnostic?.code !== 'DEFINITION_LIMIT' ? { unwritten: true } : {}) }
	}
	if (asked && claim !== 'property' && 'only' in claim) {
		if (claim.only === 'proof') return { closure, verdict: proveClaim(compiled.result.data, asked).status === 'proved' ? { status: 'proved' } : { status: 'incomplete', reason: 'the proof did not succeed' }, cost: 1 }
		// 要的只是「真的有輸入檢查得到」，有一組就夠，和樣本夠不夠當證據無關。抽不到時照完整的主張再問一次：證明了的，bedrock 保證檢查得到。
		const sampled = sampleExpression(compiled.result.data, asked, { limits: activeProofLimits() })
		const cost = sampled.counts?.samples ?? 1
		if ((sampled.counts?.checked ?? 0) > 0) return { closure, verdict: { status: 'proved' }, cost }
		return { closure, verdict: checkClaimResult(compiled.result.data, asked).status === 'proved' ? { status: 'proved' } : { status: 'incomplete', reason: unfinishedText({ reason: 'no-samples', ...(sampled.counts ? { counts: sampled.counts } : {}) }) }, cost: cost + 1 }
	}
	const result = checkClaimResult(compiled.result.data, asked ?? (definedness ? { kind: definedness.kind, predicate: PROPERTY_NAME, assume: ASSUME_NAME, own: definedness.own } : valued ? { kind: 'defined', property: PROPERTY_NAME } : { kind: 'property', property: PROPERTY_NAME }), limits)
	const absent: AbsentPlace & InvalidPlace & UndefinedPlace = valued ? result.status === 'counterexample' ? { undefinedBy: undefinedText(world, result.diagnostic, claim.parts ?? AFTER_PARTS), ...elsewhereOf(undefinedElsewhere(world, result.diagnostic)) } : {} : asked ? result.status === 'counterexample' ? invalidAt(world, result.diagnostic) : {} : !definedness ? {} : result.status === 'counterexample' ? absentAt(world, result.diagnostic) : unsettledBy(result)
	let cost = 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
	// 前提是不是證明了永遠不成立，另外問一次（和 `expression-sampling.ts` 的性質相同）：bedrock 的「檢查不到任何輸入」不分原因，`holds` 是非線性時也不會回報檢查不到。
	// 有反例、或有樣本檢查到 `holds` 時前提成立過，不必問。
	const reached = result.status === 'counterexample' || (result.status === 'sampled' && result.counts.checked > 0) || ((asked !== undefined || valued) && result.status === 'proved')
	if (valued && neverReached(result)) return { closure, verdict: { status: 'vacuous' }, cost }
	if (!reached && assume !== TRUE) {
		const never = compileDefinitions(world, closure, undefined, { predicates: { [ASSUME_NAME]: assume } })
		cost += 1
		if (never.result.valid && proveClaim(never.result.data, { kind: 'never', predicate: ASSUME_NAME }).status === 'proved') return { closure, verdict: { status: 'vacuous' }, cost }
	}
	// 筆數會變的改法（補格式組 3b）：每一組走得到的輸入都因為別的清單的 ref 指不到而不算數時，bedrock 照樣回報證明，所以另外找一組真的檢查得到的輸入；找不到就不能說證明了。
	// 這個結果也改了 ref 相連的別的清單時，它操作後的值也要指得到，所以一起看（`alongside`）。
	const together = { ...property.followUp, ...property.alongside }
	if (claim === 'property' && result.status === 'proved' && resizedLists(world, together).length > 0) {
		const joint = { ...stored, followUp: together }
		const reach = reachesHolds(world, property.alongside ? closureOf(world, [], referencesOf(joint)) : closure, joint)
		cost += reach.cost
		if (!reach.found) return { closure, verdict: { status: 'incomplete', reason: NOT_REACHED }, cost }
	}
	// 同樣的改法，另一份 ref 相連的清單也被這個結果改、這裡卻當成沒有改：指不到的 ref 可能擋掉了真的反例。證明不看 ref 指不指得到，不受影響。
	const few = result.status === 'incomplete' && tooFew(result)
	const behind = result.status === 'sampled' || few ? refsLeftBehind(world, closure, property) : undefined
	if (behind !== undefined) return { closure, verdict: { status: 'incomplete', reason: `the outcome also changes ${world.keyOf(behind) ?? behind}, which a ref connects to a list the effects change, and the claim does not read its value after the outcome, so inputs that matter may have been left out` }, cost }
	switch (result.status) {
		case 'proved': return { closure, verdict: { status: 'proved' }, cost }
		case 'sampled': return { closure, verdict: { status: 'sampled', counts: result.counts, ...(result.distinct === undefined ? {} : { distinct: result.distinct }), ...(result.exhausted ? { exhausted: true } : {}), ...(result.bounded ? { bounded: result.bounded } : {}) }, cost, ...absent }
		case 'counterexample': return { closure, raw: result.inputs, verdict: { status: 'counterexample', found: result.found, inputs: inputsBack(world, result.inputs), ...(result.followUp ? { followUp: inputsBack(world, result.followUp) } : {}), minimal: result.minimal }, cost, ...absent }
		case 'incomplete':
			// 「檢查不到任何輸入」的其他原因（第二組輸入永遠超出範圍、求值永遠失敗）是檢查沒有完成（D360、D361）。
			if (result.reason === 'vacuous') return { closure, verdict: { status: 'incomplete', reason: 'no valid input reaches the claim: the values after the effects are always out of range, or evaluation always fails' }, cost, ...(asked ? { unreached: true } : {}) }
			return { closure, verdict: { status: 'incomplete', reason: 'internal' in result ? `the check failed with an internal error (${result.internal})` : unfinishedText(unfinishedOf(result)), ...settledIf(few) }, cost, ...(!('internal' in result) && result.reason === 'no-samples' && (result.counts?.failed ?? 0) + (result.counts?.limited ?? 0) === 0 ? { unmet: true } : {}) }
	}
}

/** `followUp` 裡筆數會變的清單，和這個結果也改、但 `followUp` 沒有寫的名詞之間有 ref（哪一個方向都算），而且證明的輸入有那個名詞：那個名詞的 ID。 */
function refsLeftBehind(world: ExpressionWorld, closure: Closure, { followUp = {}, moved = [] }: StoredConclusionProperty): string | undefined {
	const changed = resizedLists(world, followUp)
	return moved.find(noun => closure.nouns.has(noun) && !closure.typeOnly.has(noun) && changed.some(other => refConnected(world, noun, other)))
}

// ---- 兩個 `effect` 的比對 ----

/** 一個（結果、名詞）的比對：`effects` 是改它的 `effect`（兩個以上）。 */
export type EffectConflictSubject = Readonly<{ operation: string; outcome: string; position: number; noun: string; effects: readonly EffectRef[] }>

/** 一個操作要比對的（結果、名詞）：沒有軟刪除的操作，結果的 `changes`、`returns` 列的名詞有兩個以上的 `effect`（list 名詞要有兩個都改的欄位）。 */
export function effectConflictSubjects(world: ExpressionWorld, operationId: string): readonly EffectConflictSubject[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const list = Array.isArray(operation.data.outcomes) ? operation.data.outcomes : []
	const subjects: EffectConflictSubject[] = []
	for (const outcome of operation.outcomes) {
		const position = list.findIndex(item => isRecord(item) && item.id === outcome.id)
		const effects = outcomeEffects(world, operationId, outcome.id)
		const nouns = [...new Set(effects.flatMap(item => Object.keys(item.effect.set)))].filter(noun => outcome.changes.includes(noun) || outcomeReturns(outcome, noun)).sort()
		for (const noun of nouns) {
			const setting = effects.filter(item => Object.hasOwn(item.effect.set, noun))
			if (setting.length < 2) continue
			subjects.push({ operation: operationId, outcome: outcome.id, position: position < 0 ? 0 : position, noun, effects: setting })
		}
	}
	return subjects
}

/** 這些 `effect` 讀到這個操作會回傳的名詞（見檔頭「回傳的名詞被操作前的運算式讀到」），或別的結果才由系統挑的名詞（D524）時的原因；沒有讀到時是 undefined。 */
export function readsReturned(world: ExpressionWorld, operation: string, effects: readonly EffectRef[]): string | undefined {
	const returned = returnedOnlyAfter(world, operation)
	const nouns = new Set(effects.flatMap(item => [...returnedReadByEffect(world, item.effect, returned).keys()]))
	const shown = (found: ReadonlySet<string>) => [...found].sort().map(noun => world.keyOf(noun) ?? noun).join(', ')
	if (nouns.size > 0) return `an effect of the outcome reads ${shown(nouns)}, which the operation returns and which has no value before it (validate reports it)`
	const unpicked = new Set(effects.flatMap(item => [...returnedReadByEffect(world, item.effect, unpickedByEffect(world, operation, item.effect.outcome)).keys()]))
	return unpicked.size === 0 ? undefined : `an effect of the outcome reads ${shown(unpicked)}, which only another outcome lets the system pick (validate reports it)`
}

/**
 * 主張在哪裡算：執行主張的地方（`claim-runner.ts`，D499），或已經在它自己的內容裡、直接算。一個主張要看別的主張的結果（「那個主張自己會報」）時也用前者：拿那個主張自己的內容算，結果才和它自己的
 * 一定相同（`expression-sampling.ts` 的 `ownSampling`）。
 */
export type ClaimPlace = 'executor' | 'here'

/**
 * `changes` 列了卻沒有 `effect` 的名詞怎麼改。別的操作讓系統挑的、回傳的不能教人寫 `effect`：它們留在 `changes` 就會被 `operation.changes_chosen_noun`（D524）、
 * `operation.changes_returned_noun`（D515）擋。
 */
function changesFix(world: ExpressionWorld, nouns: readonly string[]): string {
	const names = (list: readonly string[]) => list.map(noun => world.keyOf(noun) ?? noun).join(', ')
	const { choices, returns } = nounUses(world)
	const picked = nouns.filter(noun => choices.has(noun))
	const returned = nouns.filter(noun => !choices.has(noun) && returns.has(noun))
	const rest = nouns.filter(noun => !choices.has(noun) && !returns.has(noun))
	const them = (list: readonly string[]) => list.length === 1 ? 'it' : 'them'
	return [
		...(picked.length === 0 ? [] : [`Take ${names(picked)} out of the changes: the system picks ${them(picked)} in another operation, for that one call. Store the picked value in another noun there, and read that noun`]),
		...(returned.length === 0 ? [] : [`Take ${names(returned)} out of the changes: another operation returns ${them(returned)}, for that one call. There, give another noun an effect with the same expression as the returned one, and read that noun`]),
		...(rest.length === 0 ? [] : [`Set ${names(rest)} in expression.effects of a Rule anchored on this outcome as effect, or take ${them(rest)} out of the changes if the outcome does not change ${them(rest)}`]),
	].join('. ')
}

/** 在 `where` 算一個主張；算不出來（`ClaimRunError`）時 `forget` 把它從快取拿掉，下一次重新算。 */
export function inPlace<Check>(where: ClaimPlace, world: ExpressionWorld, claim: ClaimSubject, compute: () => Promise<Check>, forget: () => void): Promise<Check> {
	const found = where === 'here' ? compute() : runClaim<Check>(world, claim)
	found.catch(forget)
	return found
}

const conflictCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<ConclusionCheck>>>>()

/** 一個（結果、名詞）的比對（見檔頭；依世界、Lifecycle 解析器快取）。 */
export function checkEffectConflict(world: ExpressionWorld, subject: EffectConflictSubject, lifecycles: LifecycleDomainResolver, where: ClaimPlace = 'executor'): Promise<ConclusionCheck> {
	let byResolver = conflictCache.get(world)
	if (!byResolver) conflictCache.set(world, byResolver = new WeakMap())
	let bySubject = byResolver.get(lifecycles)
	if (!bySubject) byResolver.set(lifecycles, bySubject = new Map())
	const key = `${subject.operation}\u0000${subject.outcome}\u0000${subject.noun}`
	let found = bySubject.get(key)
	if (!found) bySubject.set(key, found = inPlace(where, world, { kind: 'effect', operation: subject.operation, outcome: subject.outcome, noun: subject.noun }, () => computeEffectConflict(world, subject, lifecycles), () => bySubject.delete(key)))
	return found
}

/** 另一份內容上的反例，在這裡是不是也讓這個（結果、名詞）的 `effect` 不一致（`replay.ts`）。 */
export async function replayEffectConflict(world: ExpressionWorld, subject: EffectConflictSubject, lifecycles: LifecycleDomainResolver, inputs: ExpressionInputs): Promise<ReplayOutcome> {
	return replayOutcome(await computeEffectConflict(world, subject, lifecycles, inputs))
}

async function computeEffectConflict(world: ExpressionWorld, subject: EffectConflictSubject, lifecycles: LifecycleDomainResolver, replay?: ExpressionInputs): Promise<ConclusionCheck> {
	const premise = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	if (premise.status !== 'complete') return { verdict: { status: 'incomplete', reason: premise.reason }, cost: 0 }
	const noun = world.noun(subject.noun)
	if (!noun?.type) return { verdict: { status: 'incomplete', reason: `the noun ${subject.noun} has no type` }, cost: 0 }
	const unread = readsReturned(world, subject.operation, subject.effects)
	if (unread) return { verdict: { status: 'incomplete', reason: unread }, cost: 0 }
	let cost = 0
	/** 沒有完成的一對裡最嚴重的（{@link severity}）。 */
	let incomplete: IncompleteVerdict | undefined
	let sampled: Extract<ConclusionVerdict, { status: 'sampled' }> | undefined
	let vacuous = false
	// 每一對都比：list 名詞只比兩個都改的欄位，相等不會遞移到沒有共同欄位的一對（D495 (2)）。
	for (const [at, left] of subject.effects.entries()) {
		for (const right of subject.effects.slice(at + 1)) {
			const property = pairHolds(world, noun.type, subject.noun, left.effect.set[subject.noun], right.effect.set[subject.noun], subject.effects.map(item => item.effect.set[subject.noun]))
			if (property === undefined) continue
			if ('reason' in property) {
				incomplete = worse(incomplete, { status: 'incomplete', reason: property.reason })
				continue
			}
			// 化簡掉的分支讀到的值也要求得出，所以兩個 `effect` 的引用另外給。
			const reads = [left, right].flatMap(item => referencesOf({ followUp: { [subject.noun]: item.effect.set[subject.noun] }, holds: TRUE }))
			const checked = await underPicks(world, subject, premise, [...referencesOf(property), ...reads], lifecycles, replay, given => proveProperty(world, given, property, lifecycles, reads, replay))
			cost += checked.cost
			const verdict = checked.verdict
			if (verdict.status === 'counterexample') return { verdict: { ...verdict, pair: [left, right] }, cost }
			if (verdict.status === 'incomplete') incomplete = worse(incomplete, verdict)
			else if (verdict.status === 'sampled') sampled = sampled ? weaker(sampled, verdict) : verdict
			else if (verdict.status === 'vacuous') vacuous = true
		}
	}
	if (incomplete) return { verdict: incomplete, cost }
	if (vacuous) return { verdict: { status: 'vacuous' }, cost }
	return { verdict: sampled ?? { status: 'proved' }, cost }
}

type IncompleteVerdict = Extract<ConclusionVerdict, { status: 'incomplete' }>
/** 沒有完成的有多嚴重：算完了，只差求不出的部分，真的沒算完。 */
const severity = ({ settled, certain }: IncompleteVerdict): number => settled ? 0 : certain ? 1 : 2
const worse = (known: IncompleteVerdict | undefined, next: IncompleteVerdict): IncompleteVerdict => known && severity(known) >= severity(next) ? known : next

/** 兩次抽樣通過合成一個：樣本數用比較少的那一個（證據照最弱的算，D526），限定大小取比較小的；有一個沒有查到就沒有。 */
function weaker(first: Extract<ConclusionVerdict, { status: 'sampled' }>, second: Extract<ConclusionVerdict, { status: 'sampled' }>): Extract<ConclusionVerdict, { status: 'sampled' }> {
	const reached = ({ counts, distinct }: typeof first) => distinct ?? counts.checked
	const { bounded, ...fewer } = reached(second) < reached(first) ? second : first
	const other = first.bounded === bounded ? second.bounded : first.bounded
	if (!bounded || !other) return fewer
	const unreached = first.bounded!.unreached ?? second.bounded!.unreached
	return { ...fewer, bounded: { size: Math.min(bounded.size, other.size), ...(unreached ? { unreached } : {}) } }
}

// ---- `effect` 之後的 invariant ----

/** 一個錨在操作上的 invariant 錨點（算進來的：Rule 沒有刪除、操作沒有軟刪除、結果是那個操作的、Predicate 存在而且沒有刪除）。 */
export type InvariantSubject = Readonly<{ rule: string; index: number; operation: string; outcome: string; predicate: string }>

export function invariantSubject(world: ExpressionWorld, ruleId: string, index: number): InvariantSubject | undefined {
	if (world.ruleDeleted(ruleId)) return undefined
	const anchor = anchorsOf(world.rule(ruleId)?.data ?? {})[index]
	if (!anchor || !isOperationAnchor(anchor) || anchor.kind !== 'invariant' || anchor.outcome === undefined || anchor.predicate === undefined) return undefined
	const operation = world.operation(anchor.operationId)
	if (!operation || operation.deleted || !operation.outcomes.some(outcome => outcome.id === anchor.outcome)) return undefined
	const predicate = world.definition(anchor.predicate)
	if (!predicate || predicate.kind !== 'predicate' || predicate.deleted) return undefined
	return { rule: ruleId, index, operation: anchor.operationId, outcome: anchor.outcome, predicate: anchor.predicate }
}

const invariantCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<ConclusionCheck>>>>()

/** 一筆錨在操作上的 invariant 的證明（見檔頭；依世界、Lifecycle 解析器快取）。 */
export function checkOperationInvariant(world: ExpressionWorld, subject: InvariantSubject, lifecycles: LifecycleDomainResolver, where: ClaimPlace = 'executor'): Promise<ConclusionCheck> {
	let byResolver = invariantCache.get(world)
	if (!byResolver) invariantCache.set(world, byResolver = new WeakMap())
	let bySubject = byResolver.get(lifecycles)
	if (!bySubject) byResolver.set(lifecycles, bySubject = new Map())
	const key = `${subject.rule}\u0000${subject.index}`
	let found = bySubject.get(key)
	if (!found) bySubject.set(key, found = inPlace(where, world, { kind: 'invariant', rule: subject.rule, index: subject.index }, () => computeInvariant(world, subject, lifecycles), () => bySubject.delete(key)))
	return found
}

/** 另一份內容上的反例，在這裡是不是也讓這個 invariant 在 `effect` 之後不成立（`replay.ts`）。 */
export async function replayOperationInvariant(world: ExpressionWorld, subject: InvariantSubject, lifecycles: LifecycleDomainResolver, inputs: ExpressionInputs): Promise<ReplayOutcome> {
	return replayOutcome(await computeInvariant(world, subject, lifecycles, inputs))
}

/** Predicate 讀到的名詞裡，這個結果有好幾個 `effect` 改、要比對一不一致的。 */
const conflictsRead = (world: ExpressionWorld, subject: InvariantSubject, read: Closure): readonly EffectConflictSubject[] =>
	effectConflictSubjects(world, subject.operation).filter(item => item.outcome === subject.outcome && read.nouns.has(item.noun) && !read.typeOnly.has(item.noun))

async function computeInvariant(world: ExpressionWorld, subject: InvariantSubject, lifecycles: LifecycleDomainResolver, replay?: ExpressionInputs): Promise<ConclusionCheck> {
	const checked = await computeInvariantAfter(world, subject, lifecycles, replay)
	if (replay || (checked.verdict.status !== 'proved' && checked.verdict.status !== 'sampled')) return checked
	// 比對兩個 `effect` 時檢查到的輸入太少（D529）：照樣找反例，但是沒有找到時不能說 invariant 成立。
	for (const conflict of conflictsRead(world, subject, closureOf(world, [subject.predicate]))) {
		const { verdict } = await checkEffectConflict(world, conflict, lifecycles)
		if (verdict.status === 'incomplete' && verdict.settled) return { ...checked, verdict: { status: 'incomplete', reason: comparisonUnfinished(world, conflict, verdict.reason), settled: true } }
	}
	return checked
}

/** 給人看的 Lifecycle：主體的名稱（沒有時是 ID）。 */
function lifecycleName(world: ExpressionWorld, id: string): string {
	const subject = world.resource('lifecycle', id)?.data.subject
	return isRecord(subject) && typeof subject.title === 'string' && subject.title !== '' ? subject.title : id
}

const ROWS_UNTIL_THEN = 'until then only the example rows that test the operation check it'
const OUTPUT_FIX = `Let the Predicate read a formula or another Predicate that says the same as that output, since those are computed again after the effects; ${ROWS_UNTIL_THEN}`
/** 沒有寫 `assume` 的錨點不抽樣，也不提醒（D368、`docs/plan/strictness.md`），所以要連 `assume` 一起教。 */
const STATE_FIX = 'State what must hold in that state as an invariant anchored on the state of the Lifecycle ({ lifecycleId, state }) instead, and give that anchor an assume that says what is already known about the values there: without an assume it is not sampled either. Whether this outcome makes it true is still checked only by example rows, and validate does not report that, so add a row that enters the state from values that do not satisfy it'

const comparisonUnfinished = (world: ExpressionWorld, { noun }: EffectConflictSubject, reason: string): string => `comparing the effects on ${world.keyOf(noun) ?? noun} did not finish (${reason})`

async function computeInvariantAfter(world: ExpressionWorld, subject: InvariantSubject, lifecycles: LifecycleDomainResolver, replay?: ExpressionInputs): Promise<ConclusionCheck> {
	const operation = world.operation(subject.operation)!
	const outcome = operation.outcomes.find(item => item.id === subject.outcome)!
	// 結果的內容形狀不對（手改 Git，A 級已經報了）：改了、回傳了什麼都不知道，不證。
	const repaired = operation.outcomes.find(outcomeRepaired)
	if (repaired) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the content of the outcome ${repaired.key} is not valid (validate reports it), so what it changes and returns is not known` }, cost: 0 }
	const read = closureOf(world, [subject.predicate])
	if (read.problems.length > 0) return { verdict: { status: 'incomplete', reason: 'a reference of the Predicate does not resolve, or the type of a formula it reads is not valid (validate reports it)' }, cost: 0 }
	// 讀這個結果觸發或建立的 Lifecycle 的狀態：操作後的狀態不是名詞值的函數，不證（11 §7.4）。
	const touched = new Set([...(outcome.events ?? []).map(event => event.lifecycleId), ...(outcome.creates === undefined ? [] : [outcome.creates])])
	const stateRead = [...read.states.values()].find(variable => touched.has(variable.lifecycleId))
	if (stateRead) return { verdict: { status: 'skipped', reason: 'state', detail: `the Predicate reads the state of the Lifecycle ${lifecycleName(world, stateRead.lifecycleId)}, which the outcome ${outcome.key} changes, and the state after the operation follows the events, not the values of nouns`, fix: STATE_FIX }, cost: 0 }
	const effects = outcomeEffects(world, subject.operation, subject.outcome)
	const effected = new Set(effects.flatMap(item => Object.keys(item.effect.set)))
	// 這個操作回傳、沒有 `definedBy` 的名詞：這個結果沒有回傳它時，之後沒有它的值，不能拿操作前的值（任取的）來證。有 `definedBy` 的在每個結果之後都照定義算（D515）。
	const onlyAfter = invariantReadsOnlyAfter(world, subject)
	const names = (nouns: readonly string[]) => nouns.map(noun => world.keyOf(noun) ?? noun).join(', ')
	const absent = onlyAfter.filter(noun => !outcomeReturns(outcome, noun))
	if (absent.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads ${names(absent)}, which the outcome ${outcome.key} does not return, so ${absent.length === 1 ? 'it has' : 'they have'} no value after it`, fix: `Anchor the invariant on the outcomes that return ${names(absent)}, or list ${absent.length === 1 ? 'it' : 'them'} in the returns of ${outcome.key}` }, cost: 0 }
	// 系統只在別的結果才挑的名詞（D524）：這個結果沒有它的值。同一個錨點已經報了 `anchor.operation_reads_chosen_noun`（B 級），所以沒有 `fix`、不另外報（D530）。
	const unpicked = targetNounsRead(world, [{ kind: 'definition', id: subject.predicate }], unpickedByEffect(world, subject.operation, subject.outcome))
	if (unpicked.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads ${names(unpicked)}, which the system picks only in another outcome, so ${unpicked.length === 1 ? 'it has' : 'they have'} no value after the outcome ${outcome.key}` }, cost: 0 }
	const uncomputed = onlyAfter.filter(noun => !effected.has(noun))
	const unwritable = uncomputed.filter(noun => !returnWritable(world.noun(noun)?.type))
	if (uncomputed.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads ${names(uncomputed)}, which the outcome ${outcome.key} lists in its returns and no effect computes`, fix: unwritable.length > 0 ? `There is no way yet to write how ${names(unwritable)} is computed, so nothing can check this for now: say it in the statement of a Rule` : `Set ${names(uncomputed)} in expression.effects of a Rule anchored on this outcome as effect` }, cost: 0 }
	// 讀到 `changes` 列了卻沒有 `effect` 的名詞：「已表達、模型不可驗」（D455 (3)、D464 (1)）。
	const unverifiable = [...read.nouns].filter(noun => !read.typeOnly.has(noun) && outcome.changes.includes(noun) && !effected.has(noun) && definedByOf(world.noun(noun)?.data) === undefined).sort()
	if (unverifiable.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads ${names(unverifiable)}, which the outcome ${outcome.key} lists in its changes and no effect computes`, fix: changesFix(world, unverifiable), unset: unverifiable }, cost: 0 }
	// 讀到的決策表輸出（遞移，包括由輸出算出的名詞，D468）讀這個結果改的名詞或 Lifecycle：證明裡輸出是操作前的值，`effect` 之後不會重算，操作後的輸出算不出來，照
	// 「已表達、模型不可驗」不證。
	const computed = computedNouns(world, read)
	if (computed.problem !== undefined) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `${computed.problem}, so its value after the outcome ${outcome.key} cannot be computed`, fix: 'Correct that definition' }, cost: 0 }
	const outputs = new Set([...read.outputs, ...computed.outputs.values()])
	if (outputs.size > 0) {
		const reads = outputReads(world, outputs)
		const shown = [...outputs].map(id => outputName(world, id)).sort().join(', ')
		if ('reason' in reads) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads the output ${shown}, and ${reads.reason}, so the output after the outcome ${outcome.key} cannot be computed`, fix: 'Correct that decision table' }, cost: 0 }
		const lifecycle = [...reads.lifecycles].find(id => touched.has(id))
		if (lifecycle !== undefined) return { verdict: { status: 'skipped', reason: 'state', detail: `the Predicate reads the output ${shown}, whose decision table reads the state of the Lifecycle ${lifecycleName(world, lifecycle)}, which the outcome ${outcome.key} changes, and the state after the operation follows the events, not the values of nouns`, fix: STATE_FIX }, cost: 0 }
		const changed = [...reads.nouns].filter(noun => outcome.changes.includes(noun)).sort()
		if (changed.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads the output ${shown}, whose decision table reads ${names(changed)}, which the outcome ${outcome.key} changes; the output is not computed again after the effects`, fix: OUTPUT_FIX }, cost: 0 }
		const returned = targetNounsRead(world, [...outputs].map(id => ({ kind: 'output', id })), returnedOnlyAfter(world, subject.operation))
		if (returned.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads the output ${shown}, whose decision table reads ${names(returned)}, which the operation returns; the output is not computed again after the effects`, fix: OUTPUT_FIX }, cost: 0 }
	}
	// 讀到兩個 `effect` 不一致的名詞（D355 (3)）；比對沒有完成時這個證明也不完整，除非沒有完成的只有求不出的部分
	// （`certain`）：確定的部分兩個 `effect` 一致，invariant 在那裡照樣查（D495 (1)）。
	for (const conflict of conflictsRead(world, subject, read)) {
		const verdict = (await checkEffectConflict(world, conflict, lifecycles)).verdict
		if (verdict.status === 'counterexample') return { verdict: { status: 'skipped', reason: 'conflict', detail: `two effects of the outcome ${outcome.key} compute different values of ${world.keyOf(conflict.noun) ?? conflict.noun}` }, cost: 0 }
		if (verdict.status === 'incomplete' && !verdict.certain && !verdict.settled) return { verdict: { status: 'incomplete', reason: comparisonUnfinished(world, conflict, verdict.reason) }, cost: 0 }
	}
	const premise = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	if (premise.status !== 'complete') return { verdict: { status: 'incomplete', reason: premise.reason }, cost: 0 }
	// 只留 Predicate 讀得到的名詞（經過公式、Predicate、`definedBy`；讀到的決策表讀這個結果改的名詞時上面已經不證）：別的名詞的 `effect` 不影響 invariant，它讀的表有缺口、算出的值超出範圍都不該算進來。
	const readNouns = [...outcome.changes, ...outcome.returns ?? []].filter(noun => read.nouns.has(noun) && !read.typeOnly.has(noun))
	const unread = readsReturned(world, subject.operation, effects.filter(item => Object.keys(item.effect.set).some(noun => readNouns.includes(noun))))
	if (unread) return { verdict: { status: 'incomplete', reason: unread }, cost: 0 }
	const followUp = mergedEffects(world, effects, readNouns)
	// 沒有 `effect` 時操作後的值就是操作前的值（`changes` 沒列的維持原值，列了卻沒有 `effect` 的上面已經不證）。
	const changed = Object.keys(followUp).length > 0
	// 好幾個 `effect` 改同一個名詞時 `followUp` 只取一個：其他的求不出的輸入上，兩個 `effect` 一不一致也不知道。
	const effectReads = effects.flatMap(item => Object.entries(item.effect.set).filter(([noun]) => Object.hasOwn(followUp, noun)).flatMap(([noun, value]) => referencesOf({ followUp: { [noun]: value }, holds: TRUE })))
	const moved = [...outcome.changes, ...outcome.returns ?? []].filter(noun => !Object.hasOwn(followUp, noun))
	const alongside = mergedEffects(world, effects, moved.filter(noun => Object.keys(followUp).some(other => refConnected(world, noun, other))))
	const basis = invariantPremise(world, subject)
	const partial = partlyMerged(world, effects, Object.keys(followUp))
	const compared = comparisons(world, partial)
	/** 只有比對讀的名詞：反例裡沒有它們的值，看不出別的 `effect` 在那裡求不求得出。 */
	const comparing = compared.length === 0 ? undefined : closureOf(world, [], referencesOf({ holds: allOf(compared) }))
	const besides = comparing ? [...comparing.nouns].filter(noun => !comparing.typeOnly.has(noun) && definedByOf(world.noun(noun)?.data) === undefined && (!read.nouns.has(noun) || read.typeOnly.has(noun))).sort() : []
	/** 選到的 `effect` 讀的名詞：換掉它的值，反例就變了。 */
	const setsRead = closureOf(world, [], referencesOf({ followUp, holds: TRUE })).nouns
	/** `followUp` 看不出求不求得出值的。純量取的是第一個，那一個已經在裡面。清單的 `onlyIf` 要和別的 `effect` 一起看（{@link effectGiven}），單獨改完可能不合法。 */
	const others = partial.flatMap(({ noun, type, setters }) => setters.slice(type.type === 'list' ? 0 : 1).flatMap((ref) => {
		if (type.type !== 'list') return [{ noun, asks: { followUp: { [noun]: ref.effect.set[noun] }, holds: TRUE } }]
		const holds = effectGiven(world, ref, effects, [noun])
		return holds === undefined ? [] : [{ noun, asks: { holds } }]
	}))
	/** `assumed`：前提有沒有「操作前 Predicate 成立」。有、而且操作後的值就是操作前的值時，前提已經說它求得出值，不用再問（D539）；其他的都要問，不看它讀的是哪一種名詞。 */
	const proveWith = (assumed: boolean, more: readonly unknown[] = [], again = replay) => {
		const parts = [...more, ...(assumed ? [{ predicate: subject.predicate }] : [])]
		const property: StoredConclusionProperty = {
			...(parts.length > 0 ? { assume: allOf(parts) } : {}),
			...(changed ? { followUp, sourceOnly: callOnly(world, subject.operation, effects) } : {}),
			holds: changed ? { predicate: subject.predicate, run: 'followUp' } : { predicate: subject.predicate },
			moved,
			...(Object.keys(alongside).length > 0 ? { alongside } : {}),
			// 有 `more` 時是排除了求不出的輸入再證，已經知道有求不出的，不用問。
			...((assumed && !changed) || more.length > 0 ? {} : { everywhere: { unshown: onlyAfter, others } }),
		}
		return underPicks(world, subject, premise, [...referencesOf(property), ...effectReads], lifecycles, again, given => proveProperty(world, given, property, lifecycles, effectReads, again))
	}
	/**
	 * 一個 `effect` 移除、另一個改成沒有值的筆，合起來只剩移除；兩個都整份換掉，或改同一個純量名詞時只取一個。看不出另一個求不出值、這個結果其實沒有答案（另外報）。這種輸入上的反例不算（D464「算得出」）：
	 * 反例的那一組上每一對都比得出來時是真的，不然加上兩兩比得出來的前提再證一次。再證也沒有反例時，那一組就是求不出的，是檢查沒有完成。
	 */
	const prove = async (assumed: boolean): Promise<ConclusionCheck> => {
		const first = await proveWith(assumed)
		if (first.verdict.status !== 'counterexample' || compared.length === 0) return first
		let { cost } = first
		if (!replay) {
			const { inputs } = first.verdict
			const real = async (values: SampledInputs): Promise<boolean> => {
				const replayed = await proveWith(assumed, compared, inputsAgain(world, values))
				cost += replayed.cost
				return replayed.verdict.status === 'counterexample'
			}
			/** 換過或補過值的反例：操作後的值裡，沒有 `effect` 改的名詞也跟著換（換的名詞選到的 `effect` 都不讀，它改的不變）；沒有再縮小，不能說是最小的。 */
			const found = (values: SampledInputs, verdict = first.verdict as Extract<ConclusionVerdict, { status: 'counterexample' }>): ConclusionCheck => {
				const after = verdict.followUp && Object.fromEntries(Object.entries(verdict.followUp).map(([noun, value]) => [noun, Object.hasOwn(followUp, noun) || !Object.hasOwn(values, noun) ? value : values[noun]]))
				return { ...first, verdict: { ...verdict, inputs: values, ...(after ? { followUp: after } : {}), minimal: false }, cost }
			}
			if (await real(inputs)) return { ...first, cost }
			// 反例沒有的名詞補上每一個 `effect` 都求得出的一組值，再看一次。
			const answering = besides.length === 0 ? undefined : await checkClaim(world, premise.certain, { assume: allOf(compared), holds: FALSE, given: besides }, lifecycles, effectReads)
			cost += answering?.cost ?? 0
			const values: SampledInputs = answering?.verdict.status === 'counterexample' ? answering.verdict.inputs : {}
			const filled = (from: SampledInputs): SampledInputs => ({ ...Object.fromEntries(besides.filter(noun => Object.hasOwn(values, noun)).map(noun => [noun, values[noun]])), ...from })
			if (besides.length > 0 && await real(filled(inputs))) return found(filled(inputs))
			// 比得出來的條件有除法時，證明層看不懂；換成每一個除數都不是 0 通常看得懂，在那裡另外找一個反例。
			const dividing = compared.map(pair => divisorsNotZero(world, pair))
			const other = dividing.every(divisors => divisors.length === 0) ? undefined : await proveWith(assumed, compared.flatMap((pair, at) => dividing[at]!.length === 0 ? [pair] : dividing[at]!))
			cost += other?.cost ?? 0
			if (other?.verdict.status === 'counterexample' && await real(filled(other.verdict.inputs))) return found(filled(other.verdict.inputs), other.verdict)
			// 還是沒有時，把只有比對讀的名詞換成和反例有關的值，一組一組試。
			for (const tried of nearbyValues(world, besides.filter(noun => !setsRead.has(noun)), filled(inputs), first.verdict.followUp, compared)) if (await real(tried)) return found(tried)
		}
		const again = await proveWith(assumed, compared)
		cost += again.cost
		const few = again.verdict.status === 'incomplete'
		if (replay || again.verdict.status === 'counterexample' || again.verdict.status === 'skipped' || (again.verdict.status === 'incomplete' && !again.verdict.settled)) return { ...again, cost }
		const at = show(world, shownInputs(first.verdict.inputs, onlyAfter))
		// 證明了每一個 `effect` 都求得出、而且一致的地方成立時，那一組不管沒有列出的名詞是什麼，都有一個求不出（或不一致）。只是沒有找到時不能這樣說。
		const reason = again.verdict.status === 'proved' || again.verdict.status === 'vacuous'
			? `the Predicate holds wherever every effect on the same noun has a value, but one of them alone makes it false for ${at}, where another one has no value or gives another value. ${VALUE_FIX}`
			: `one effect alone makes the Predicate false for ${at}, and no inputs were found where the other effects on the same noun have the same value and it is false too, so it is not known whether this can happen. Give the noun one effect, or make sure that every effect on it has a value`
		return { verdict: { status: 'incomplete', ...(few ? {} : { certain: true }), settled: true, reason }, cost }
	}
	// 讀到的全部是這次呼叫的參數（D521，見檔頭）：不加「操作前就滿足」。那個前提沒有限制存下來的資料，拿掉它找到的反例和一般的一樣是已知矛盾，不用再分。
	if (basis !== 'returned') return prove(basis === 'before')
	// 讀到這個操作回傳的名詞（見檔頭）：它的值只屬於這一次呼叫，不拿「操作前就滿足 invariant」當前提——那個前提會把真的會發生的呼叫排除掉、證出錯的「成立」（只讀 `params` 算出的回傳值時，前提就是結論）。
	const free = await prove(false)
	if (free.verdict.status !== 'counterexample') return free
	// 算出來的值沒有用到存下來的資料：拿掉的前提沒有限制它，反例和只讀參數時一樣是已知矛盾。條件讀什麼不影響（D525）。
	if (readsOnlyThisCall(world, operation, subject.predicate, effectReads)) return free
	const assumed = await prove(true)
	const cost = free.cost + assumed.cost
	if (assumed.verdict.status === 'counterexample') return { ...assumed, cost }
	const returnedRead = invariantReturnedReads(world, subject)
	const returned = returnedNouns(operation.outcomes)
	const given = [...(returnedRead.some(noun => returned.has(noun)) ? ['returns'] : []), ...(returnedRead.some(noun => !returned.has(noun)) ? ['picks'] : [])].join(' or ')
	// 加上前提的那一次沒有算完時，那裡可能還有真的反例，不能說檢查算完了。
	const settled = assumed.verdict.status === 'proved' || assumed.verdict.status === 'vacuous' || assumed.verdict.status === 'sampled' || (assumed.verdict.status === 'incomplete' && assumed.verdict.settled === true)
	const unfinished = assumed.verdict.status === 'incomplete' ? `. The check that does assume it did not finish: ${assumed.verdict.reason}` : ''
	return { verdict: { status: 'incomplete', ...settledIf(settled), reason: `the Predicate reads ${names(returnedRead)}, which the operation ${given} and which belongs to that one call, so nothing is assumed about the Predicate before the operation, and without that premise it is false after the outcome ${outcome.key} for ${show(world, shownInputs(free.verdict.inputs, onlyAfter))}. Its value is computed from stored data, and it is not known whether that data can occur (D525). State what the stored data must satisfy in a condition or in the type of the nouns${unfinished}` }, cost }
}

/**
 * 算出 invariant 的 Predicate 的值用到的（Predicate 和相關的 `effect`，遞移），是不是全部只屬於這一次呼叫：這個操作的參數（{@link callParams}）和它回傳的名詞，也沒有讀 Lifecycle
 * 的狀態。由定義算出的名詞（包括它回傳的）看定義讀什麼：從存下來的資料算出的不算。引用解析不到的不算。選到這個結果的條件讀什麼不看（D525）。
 */
function readsOnlyThisCall(world: ExpressionWorld, operation: WorldOperation, predicate: string, effectReads: readonly ExpressionReference[]): boolean {
	const own = [...callParams(operation), ...returnedOnlyAfter(world, operation.id)]
	return valuesRead(world, closureOf(world, [predicate], effectReads))?.every(noun => own.includes(noun)) ?? false
}

/** 一個閉包讀到值的名詞（遞移：由定義算出的名詞換成定義讀的，決策表輸出換成表讀的；只當型別的不算）。讀到 Lifecycle 的狀態，或看不出讀什麼時是 undefined。 */
function valuesRead(world: ExpressionWorld, closure: Closure): readonly string[] | undefined {
	const computed = computedNouns(world, closure)
	if (closure.problems.length > 0 || closure.states.size > 0 || computed.problem !== undefined) return undefined
	const tables = outputReads(world, [...closure.outputs, ...computed.outputs.values()])
	if ('reason' in tables || tables.lifecycles.size > 0) return undefined
	return [...[...closure.nouns].filter(noun => !closure.typeOnly.has(noun) && !computed.outputs.has(noun)), ...tables.nouns]
}

/**
 * 錨在操作上的 invariant 的證明加不加「操作前 Predicate 成立」這個前提（見檔頭）：
 * - `returned`：讀到這個操作回傳的名詞（D515）或系統挑的名詞（D524），不加；
 * - `call`：讀到的全部是只屬於這一次呼叫的參數（{@link callParams}，D521），不加。什麼都沒讀到的也是：沒有存下來的資料可以假設；
 * - `before`：其他的照舊加。只看讀到的值：參數用 ref 指到存下來的 list、Predicate 沒有沿著它讀時，讀到的還是這次呼叫的值。
 */
export function invariantPremise(world: ExpressionWorld, subject: Pick<InvariantSubject, 'operation' | 'predicate'>): 'before' | 'returned' | 'call' {
	if (invariantReturnedReads(world, subject).length > 0) return 'returned'
	const operation = world.operation(subject.operation)
	const read = operation && valuesRead(world, closureOf(world, [subject.predicate]))
	if (!read) return 'before'
	const params = callParams(operation)
	return read.every(noun => params.includes(noun)) ? 'call' : 'before'
}

/** 一個錨在操作上的 invariant 讀到的、這個操作回傳的名詞（遞移，不看是哪個結果回傳的，也不看有沒有 `definedBy`），和系統自己挑的名詞（D524）。有的話證明不用「操作前就滿足」的前提（{@link invariantPremise}）。 */
function invariantReturnedReads(world: ExpressionWorld, subject: Pick<InvariantSubject, 'operation' | 'predicate'>): readonly string[] {
	const outcomes = world.operation(subject.operation)?.outcomes ?? []
	return targetNounsRead(world, [{ kind: 'definition', id: subject.predicate }], new Set([...returnedNouns(outcomes), ...operationChoices(outcomes)]))
}

/** {@link invariantReturnedReads} 裡操作前沒有值的（{@link returnedOnlyAfter}）：沒有回傳它的結果之後也沒有值，反例裡它在操作前的值是任取的。 */
function invariantReadsOnlyAfter(world: ExpressionWorld, subject: Pick<InvariantSubject, 'operation' | 'predicate'>): readonly string[] {
	return targetNounsRead(world, [{ kind: 'definition', id: subject.predicate }], returnedOnlyAfter(world, subject.operation))
}

/** 給人看的操作前的值：操作前沒有值的名詞（`onlyAfter`），反例裡的是證明任取的，不寫出來。 */
function shownInputs(inputs: SampledInputs, onlyAfter: readonly string[]): SampledInputs {
	return onlyAfter.length === 0 ? inputs : Object.fromEntries(Object.entries(inputs).filter(([noun]) => !onlyAfter.includes(noun)))
}

type PartlyMerged = Readonly<{ noun: string; type: StoredNounType; setters: readonly EffectRef[] }>

/** 這幾個名詞裡，好幾個 `effect` 合起來之後看不出其中一個求不出值的（{@link mergedEffects}），和改它的每一個 `effect`。 */
function partlyMerged(world: ExpressionWorld, effects: readonly EffectRef[], nouns: readonly string[]): readonly PartlyMerged[] {
	return nouns.flatMap((noun) => {
		const type = world.noun(noun)?.type
		const setters = effects.filter(item => Object.hasOwn(item.effect.set, noun))
		if (!type || setters.length < 2 || (type.type === 'list' && !hidesOne(setters.map(item => item.effect.set[noun])))) return []
		return [{ noun, type, setters }]
	})
}

/** 一份清單的這些改法合起來之後，有的運算式不在裡面，或不一定會求：整份換掉時只取一個；有移除時，移除的筆不求另一個改成的值；兩個都改的欄位只取一個。改的欄位都不同時，每一個都在。 */
function hidesOne(entries: readonly unknown[]): boolean {
	const changes = entries.map(listChange)
	const fields = changes.flatMap(change => Object.keys(change?.change?.set ?? {}))
	return new Set(fields).size < fields.length || changes.some((change, index) => resizes(entries[index]) && (change === undefined || change.remove !== undefined))
}

/** `written` 和它讀的公式、Predicate 裡的每一個除數都不是 0（除數不是固定數字的）；在清單的一筆裡的是每一筆都不是 0。用來找反例，不是證明：比需要的嚴（例如走不到的分支也算），找到的要另外重放。 */
function divisorsNotZero(world: ExpressionWorld, written: unknown): readonly unknown[] {
	const found = new Map<string, unknown>()
	const walk = (node: unknown, within: (holds: unknown) => unknown): void => {
		if (Array.isArray(node)) return node.forEach(item => walk(item, within))
		if (!isRecord(node) || isRecord(node.literal)) return
		if (node.op === 'div' && Array.isArray(node.args) && !(isRecord(node.args[1]) && isRecord(node.args[1].literal))) {
			const divisor: unknown = node.args[1]
			const holds = within({ op: 'neq', args: [divisor, { op: 'sub', args: [divisor, divisor] }] })
			found.set(JSON.stringify(holds), holds)
		}
		const inside = node.list === undefined ? within : (holds: unknown) => within({ op: 'forall', list: node.list, ...(node.as === undefined ? {} : { as: node.as }), holds })
		for (const [key, value] of Object.entries(node)) walk(value, key === 'list' ? within : inside)
	}
	walk(written, holds => holds)
	for (const id of closureOf(world, [], referencesOf({ holds: written })).definitions) {
		const element = world.definition(id)?.element
		walk([element?.formula?.expression, element?.predicate?.predicate], holds => holds)
	}
	return [...found.values()]
}

/** 換掉幾個名詞的值再試，最多幾組（{@link nearbyValues}）。 */
const MAX_NEARBY = 64

/**
 * 反例 `inputs` 裡，`nouns` 換成別的值的幾組輸入，最多 {@link MAX_NEARBY} 組，順序固定。數值換成反例和操作後出現的數值、差一格的、宣告的上下限、運算裡寫的數值和它們的和、差；boolean 和 enum 每一個值都試；可以不給的試沒有值。
 * 好幾個名詞時，第幾個候選值就一起換第幾個，再一個一個換。其他的型別（清單、`record`、集合、文字、時間）不換。
 */
function nearbyValues(world: ExpressionWorld, nouns: readonly string[], inputs: SampledInputs, followUp: unknown, written: readonly unknown[]): readonly SampledInputs[] {
	const seen = numbersIn([inputs, followUp])
	const literals = numbersIn([written, [...closureOf(world, [], referencesOf({ holds: allOf(written) })).definitions].sort().map(id => world.definition(id)?.element)], true)
	const choices = nouns.flatMap((noun) => {
		const type = world.noun(noun)?.type
		const values = type === undefined ? [] : nearbyOf(type, seen, literals)
		return values.length === 0 ? [] : [{ noun, values }]
	})
	const tried = new Map<string, SampledInputs>()
	const add = (changed: SampledInputs): void => { if (tried.size < MAX_NEARBY) tried.set(JSON.stringify(changed), { ...inputs, ...changed }) }
	for (let at = 0; tried.size < MAX_NEARBY && choices.some(({ values }) => at < values.length); at++) {
		add(Object.fromEntries(choices.map(({ noun, values }) => [noun, values[Math.min(at, values.length - 1)]])))
		for (const { noun, values } of choices) if (at < values.length) add({ [noun]: values[at] })
	}
	return [...tried.values()]
}

/** 內容裡的數值，照出現的順序，不重複；`written` 時只取字面值。 */
function numbersIn(content: unknown, written = false): readonly string[] {
	const found = new Set<string>()
	const walk = (value: unknown): void => {
		if (typeof value === 'string' && !written && /^-?\d+(?:\.\d+)?$/.test(value)) found.add(value)
		else if (Array.isArray(value)) value.forEach(walk)
		else if (isRecord(value) && written && isRecord(value.literal)) { if (typeof value.literal.value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.literal.value)) found.add(value.literal.value) }
		else if (isRecord(value)) Object.values(value).forEach(walk)
	}
	walk(content)
	return [...found]
}

function nearbyOf(type: StoredNounType, seen: readonly string[], literals: readonly string[]): readonly unknown[] {
	const absent = type.type !== 'list' && type.optional ? [null] : []
	if (type.type === 'boolean') return [true, false, ...absent]
	if (type.type === 'enum') return [...type.values.map(item => item.value), ...absent]
	if (type.type !== 'integer' && type.type !== 'decimal' && type.type !== 'money') return absent
	const scale = type.type === 'integer' ? 0 : type.scale ?? 0
	const unit = 10n ** BigInt(scale)
	/** 換成最小單位的整數；不在格點上時是 undefined。 */
	const steps = (text: string): bigint | undefined => {
		const [whole = '0', fraction = ''] = text.replace('-', '').split('.')
		if (/[1-9]/.test(fraction.slice(scale))) return undefined
		const value = BigInt(whole) * unit + BigInt(fraction.slice(0, scale).padEnd(scale, '0') || '0')
		return text.startsWith('-') ? -value : value
	}
	const all = (texts: readonly (string | undefined)[]): readonly bigint[] => texts.flatMap(text => text === undefined ? [] : steps(text) ?? [])
	// 兩兩相加減，所以只取前面幾個。
	const [near, bounds, constants] = [all(seen).slice(0, 16), all([type.min, type.max]), all(literals).slice(0, 16)]
	const offsets = [...constants, ...near]
	const values = [...near, ...near.flatMap(value => [value + 1n, value - 1n]), ...bounds, ...constants.flatMap(value => [value, value + 1n, value - 1n]), ...near.flatMap(value => offsets.flatMap(offset => [value + offset, value - offset]))]
	const [min, max] = [type.min, type.max].map(text => text === undefined ? undefined : steps(text))
	const text = (value: bigint): string => {
		const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0')
		return canonicalExpressionDecimal(`${value < 0n ? '-' : ''}${digits.slice(0, digits.length - scale)}${scale > 0 ? `.${digits.slice(-scale)}` : ''}`)
	}
	const inRange = [...new Set(values)].filter(value => (min === undefined || value >= min) && (max === undefined || value <= max))
	return [...inRange.slice(0, MAX_NEARBY).map(text), ...absent]
}

/** {@link partlyMerged} 的每一對比得出來、而且一致的條件（{@link pairHolds}）。 */
function comparisons(world: ExpressionWorld, partial: readonly PartlyMerged[]): readonly unknown[] {
	return partial.flatMap(({ noun, type, setters }) => {
		const entries = setters.map(item => item.effect.set[noun])
		return entries.flatMap((left, index) => entries.slice(index + 1).flatMap((right) => {
			const pair = pairHolds(world, type, noun, left, right, entries)
			return pair && 'holds' in pair && pair.holds !== TRUE ? [pair.holds] : []
		}))
	})
}

/**
 * 一個結果的全部 `effect` 合成一份 `followUp`：只取 `changes`（和 `returns`）列的名詞，由定義算出的名詞不取（`effect` 不能寫它，值照定義算，D468；validate 另外報）；list 名詞照 {@link mergedListEntry} 合併，其他取第一個（D495 (2)）。同一個名詞的
 * `effect` 每一對都比過，有不一致、或合不起來時呼叫端不證，所以取哪一個都一樣。`pick` 是合不起來時改取第幾個（少於那麼多個時是最後一個）。
 */
export function mergedEffects(world: ExpressionWorld, effects: readonly EffectRef[], changes: readonly string[], pick = 0): Readonly<Record<string, unknown>> {
	const entries = new Map<string, unknown[]>()
	for (const { effect } of effects) {
		for (const [noun, value] of Object.entries(effect.set)) {
			if (changes.includes(noun) && definedByOf(world.noun(noun)?.data) === undefined) entries.set(noun, [...entries.get(noun) ?? [], value])
		}
	}
	return Object.fromEntries([...entries].map(([noun, values]) => {
		const type = world.noun(noun)?.type
		return [noun, (type?.type === 'list' ? mergedListEntry(type, values) : undefined) ?? values[Math.min(pick, values.length - 1)]]
	}))
}

// ---- `effect` 會不會讀到沒給的值（D498 (1)）----

/**
 * 「`set` 的每個運算式都求得出值，而且必填的名詞和欄位有值」寫成的 Predicate：每個運算式寫成「成立或不成立」，求得出來就成立，求不出來時整個求不出值。`optional` 的問有沒有
 * 值；必填的和自己比（集合問是不是空的），沒有值就求不出來。一定沒有值、又可以不給的不用問。沒有要問的是 undefined。`joint` 是同一個結果的別的 `effect` 也算進來的 `set`（{@link jointEffect}）：
 * `onlyIf` 照它看，別的 `effect` 改的欄位由那一個問。`others` 是合得起來的別的 `effect` 對每份清單的改法：它的 `where` 不成立、或它自己移除的筆它不會問，由改了 `onlyIf` 看的欄位的這一個問。
 *
 * list 名詞的 `edit`（設計 docs/rfc/research/logic-extension.md §4.2）照求值的順序問：`remove` 的 `where` 每一筆都要求得出；沒有被移除的，`change` 的 `where` 求得出，成立時 `set` 求得出、有值；`add` 的每一筆
 * 每個欄位求得出、必填的有值。整份換掉的問那個清單公式求不求得出。
 */
function setIsGiven(world: ExpressionWorld, set: Readonly<Record<string, unknown>>, joint: Readonly<Record<string, unknown>>, others: Readonly<Record<string, readonly ListChange[]>>): unknown {
	const parts = Object.keys(set).sort().flatMap((noun): readonly unknown[] => {
		const type = world.noun(noun)?.type
		if (!type) return []
		if (type.type !== 'list') return valueGiven(type, set[noun])
		const change = listChange(set[noun]) ?? { add: [] }
		// 整份換掉：清單公式求得出就有幾筆。
		if (isRecord(set[noun]) && !Object.hasOwn(set[noun], 'op') && !Object.hasOwn(set[noun], 'edit')) return [answered({ op: 'gte', args: [{ op: 'count', list: set[noun] }, { literal: { type: 'integer', value: '0' } }] })]
		const own = change.change?.set ?? {}
		const mapped = changedFields(joint[noun]) ?? own
		// 改了之後那一筆的值：自己改的照自己寫的（別的 `effect` 也改同一個欄位時，它的 `where` 求不求得出是它的問題），別的 `effect` 改的照合起來的，沒有改的照原本的。只改了 `onlyIf` 看的欄位時，受它決定的欄位也要問（D509）：別的 `effect` 每一筆都改它時由那一個問，不是每一筆都改時這裡問沒有改到的筆。
		const read = (field: string): unknown => Object.hasOwn(own, field) ? own[field] : Object.hasOwn(mapped, field) ? mapped[field] : { field }
		const setters = (field: StoredField): readonly unknown[] => (others[noun] ?? []).flatMap(other => other.change && Object.hasOwn(other.change.set, field.id) ? [changedWhen(other)] : [])
		const touched = (field: StoredField): boolean => Object.hasOwn(own, field.id) || (!setters(field).includes(TRUE) && Object.keys(field.type.onlyIf ?? {}).some(other => Object.hasOwn(own, other)))
		/** 被這個 `effect` 移除的筆不改，`where` 不成立的筆照抄。 */
		const whenChanged = (holds: unknown): unknown => anyOf([change.remove ?? FALSE, notOf(change.change?.where ?? TRUE), holds])
		// 看的欄位由別的 `effect` 改、求得出值又要看和那一筆無關的條件時，那個欄位另外問。
		const items: unknown[] = []
		const apart: unknown[] = []
		for (const field of type.fields.filter(touched)) {
			const governor = onlyIfOf(field.type, type.fields)?.field.id
			const known = governor !== undefined && Object.hasOwn(mapped, governor) && !Object.hasOwn(own, governor) ? definedInItem(world, noun, mapped[governor]) : { holds: TRUE, outside: TRUE }
			// 別的 `effect` 的 `where` 求不求得出是它的問題；成立的筆由它問。
			const elsewhere = Object.hasOwn(own, field.id) ? [] : setters(field).map(where => ({ where, ...conditionInItem(world, noun, where) }))
			const asked = conditionalGiven(field.type, type.fields, Object.hasOwn(own, field.id) ? own[field.id] : { field: field.id }, read, known.holds).map(part => anyOf([...elsewhere.flatMap(({ where, holds }) => [notOf(holds), where]), part]))
			const outside = allOf([known.outside, ...elsewhere.map(item => item.outside)])
			if (outside === TRUE) items.push(...asked)
			else if (asked.length > 0) apart.push(anyOf([notOf(outside), everyItem(noun, whenChanged(allOf(asked)))]))
		}
		const each = [
			...(change.remove === undefined ? [] : [answered(change.remove)]),
			...(change.change?.where === undefined ? [] : [anyOf([change.remove ?? FALSE, answered(change.change.where)])]),
			...(items.length === 0 ? [] : [whenChanged(allOf(items))]),
		]
		// 新增的一筆是一筆 `record`，沒有「這一筆」可以讀。
		const added = change.add.flatMap(item => type.fields.flatMap((field) => {
			const inside = readField(item, field.id)
			return field.type.optional && neverGiven(inside) ? [] : conditionalGiven(field.type, type.fields, inside, other => readField(item, other))
		}))
		return [...(each.length === 0 ? [] : [everyItem(noun, allOf(each))]), ...apart, ...added]
	})
	return parts.length === 0 ? undefined : allOf(parts)
}

/** 一條 Rule 的一筆 `effect`（`index` 是它在 `expression.effects` 的位置）和它的結果、所在的操作。 */
export type EffectValueSubject = Readonly<{ rule: string; effect: RuleEffect; operation: string; outcome: string }>
/** `owner`：讀到沒有的值的公式或 Predicate。`reported`：那個定義自己會報，而這個 `effect` 自己沒有直接讀可以不給的東西，不重複報。`tied` 是同樣的前提下會不會並列（D498 (2)），用得到取第一筆時才問。`failed` 是同樣的前提下求不求得出值（D540），自己寫了除數會變的除法時才問。 */
export type EffectValueCheck = EffectFailureCheck & Readonly<{ tied?: EffectFailureCheck; failed?: ConclusionCheck & UndefinedPlace }>
type EffectFailureCheck = ConclusionCheck & AbsentPlace & Readonly<{ reported?: true }>

/**
 * 要問的 `effect`：結果解析得到、沒有寫由定義算出的名詞（B 級，另外報），而且用得到 `optional`（{@link mayLackValue}），或自己寫了除數會變的除法（{@link mayDivideByZero}，D540）。都沒有的不問，既有的規格不多花預算。
 */
export function effectValueSubjects(world: ExpressionWorld, ruleId: string): readonly EffectValueSubject[] {
	if (world.ruleDeleted(ruleId)) return []
	return ruleEffects(world.rule(ruleId)?.data.expression).flatMap((effect): readonly EffectValueSubject[] => {
		const target = world.outcome(effect.outcome)
		if (!target || Object.keys(effect.set).some(noun => definedByOf(world.noun(noun)?.data) !== undefined)) return []
		if (closureOf(world, [], referencesOf({ followUp: effect.set, holds: TRUE })).problems.length > 0) return []
		return mayLackValue(readByEffect(world, effect)) || mayDivideByZero(effect.set) ? [{ rule: ruleId, effect, operation: target.operation, outcome: effect.outcome }] : []
	})
}

/** 一筆 `effect` 用得到的全部運算式和型別（遞移）。 */
function readByEffect(world: ExpressionWorld, effect: RuleEffect): readonly unknown[] {
	const closure = closureOf(world, [], referencesOf({ followUp: effect.set, holds: TRUE }))
	return [effect.set, ...[...closure.nouns].map(noun => world.noun(noun)?.type), ...[...closure.definitions].map(id => { const { formula, predicate } = world.definition(id)!.element; return [formula && { type: formulaValueType(world, formula), expression: formula.expression }, predicate?.predicate] })]
}

const effectValueCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<EffectValueCheck>>>>()

/** 一筆 `effect` 在選到它的結果時會不會讀到沒給的值（見檔頭；依世界、Lifecycle 解析器快取）。 */
export function checkEffectValues(world: ExpressionWorld, subject: EffectValueSubject, lifecycles: LifecycleDomainResolver, where: ClaimPlace = 'executor'): Promise<EffectValueCheck> {
	let byResolver = effectValueCache.get(world)
	if (!byResolver) effectValueCache.set(world, byResolver = new WeakMap())
	let bySubject = byResolver.get(lifecycles)
	if (!bySubject) byResolver.set(lifecycles, bySubject = new Map())
	const key = `${subject.rule}\u0000${subject.effect.index}`
	let found = bySubject.get(key)
	if (!found) bySubject.set(key, found = inPlace(where, world, { kind: 'effectValues', rule: subject.rule, index: subject.effect.index }, () => computeEffectValues(world, subject, lifecycles), () => bySubject.delete(key)))
	return found
}

/** {@link setIsGiven}：一個 `effect` 和同一個結果的全部 `effect`（`effects`，包括自己）一起看。`nouns` 是只問哪些名詞；沒有給時全部問。 */
function effectGiven(world: ExpressionWorld, { rule, effect }: EffectRef, effects: readonly EffectRef[], nouns = Object.keys(effect.set)): unknown {
	const joint = { ...jointEffect(world, effect, effects.map(item => item.effect)).effect.set }
	const others: Record<string, readonly ListChange[]> = {}
	// 有 `effect` 用 `edit` 時，`onlyIf` 看的欄位在合起來的那一筆上（D509）；合不起來時（B 級）只看這個 `effect` 自己的。
	for (const [noun, own] of Object.entries(effect.set)) {
		const type = world.noun(noun)?.type
		const entries = effects.filter(item => item.rule !== rule || item.effect.index !== effect.index).flatMap(item => item.effect.set[noun] ?? [])
		if (type?.type !== 'list' || entries.length === 0) continue
		const merged = mergedListEntry(type, [own, ...entries])
		if ([own, ...entries].some(resizes)) joint[noun] = merged === undefined ? own : listMap(fieldsAfter(type, [own, ...entries]))
		if (merged !== undefined) others[noun] = entries.flatMap(entry => listChange(entry) ?? [])
	}
	return setIsGiven(world, Object.fromEntries(Object.entries(effect.set).filter(([noun]) => nouns.includes(noun))), joint, others)
}

async function computeEffectValues(world: ExpressionWorld, subject: EffectValueSubject, lifecycles: LifecycleDomainResolver): Promise<EffectValueCheck> {
	const effects = outcomeEffects(world, subject.operation, subject.outcome)
	// 手改 Git 寫壞的改法（自己的，或同一個結果改同一份清單的）：不知道它改什麼，不能說都有值。
	const unfit = Object.keys(subject.effect.set).some((noun) => {
		const type = world.noun(noun)?.type
		return type?.type === 'list' && [subject.effect, ...effects.map(item => item.effect)].some(({ set }) => Object.hasOwn(set, noun) && !entryFits(type, set[noun]))
	})
	if (unfit) return { verdict: { status: 'incomplete', reason: 'the edit of a list is not written correctly, which is reported on its own' }, cost: 0 }
	const holds = effectGiven(world, subject, effects)
	if (holds === undefined) return { verdict: { status: 'proved' }, cost: 0 }
	const premise = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	const check = async (failure: FailureKind, direct: boolean): Promise<EffectFailureCheck> => {
		const kind = failure === 'absent' ? 'given' : 'settled'
		const under = (given: unknown, own: boolean) => checkClaim(world, given, { holds }, lifecycles, [], { kind, own })
		const ask = (own: boolean): Promise<EffectFailureCheck> => premise.status === 'complete' ? underPicks(world, subject, premise, referencesOf({ holds }), lifecycles, undefined, given => under(given.certain, own)) : under(TRUE, own)
		const checked = await ask(false)
		if (checked.verdict.status !== 'counterexample') return direct ? checked : { verdict: checked.verdict, cost: checked.cost }
		if (checked.owner === undefined || !reportsFailure(world, failure, checked.owner)) return checked
		// 引用的公式自己會報；這個 `effect` 自己直接讀到、自己寫的另外問。
		if (!direct) return { ...checked, reported: true }
		const own = await ask(true)
		return { ...own, cost: checked.cost + own.cost }
	}
	const read = readByEffect(world, subject.effect)
	const absent: EffectFailureCheck = mayLackValue(read) ? await check('absent', readsOptional(world, { property: { followUp: subject.effect.set, holds: TRUE } })) : { verdict: { status: 'proved' }, cost: 0 }
	const tied = mayLackValue(read) && mayTie(read) ? await check('tied', mayTie(subject.effect.set)) : undefined
	const failed = mayDivideByZero(subject.effect.set) ? await effectFails() : undefined
	return { ...absent, cost: absent.cost + (tied?.cost ?? 0) + (failed?.cost ?? 0), ...(tied ? { tied } : {}), ...(failed ? { failed } : {}) }

	/**
	 * 求不求得出值（D540）。先遇到的是自己會報的定義時，排除那些輸入再問（{@link avoidUndefined}）。
	 * 確定選到這個結果的輸入都沒有問題時，再看求不出是不是這個結果的那些（`open`）：那裡找到一組，不知道選不選得到，是檢查沒有完成（D495 (1)）。
	 * 前提整個算不出來時，證明了每一組合法的輸入都求得出才算查完。
	 */
	async function effectFails(): Promise<ConclusionCheck & UndefinedPlace> {
		const under = (given: unknown): Promise<ConclusionCheck & UndefinedPlace> => checkClaim(world, given, { holds }, lifecycles, [], { kind: 'defined', parts: EFFECT_PARTS })
		if (premise.status !== 'complete') {
			const all = await under(TRUE)
			return all.verdict.status === 'proved' ? all : { verdict: { status: 'incomplete', reason: premise.reason }, cost: all.cost }
		}
		return underPicks(world, subject, premise, referencesOf({ holds }), lifecycles, undefined, async (given) => {
			let cost = 0
			const look = async (assume: unknown): Promise<ConclusionCheck & UndefinedPlace> => {
				const avoided = new Map<string, unknown>()
				let first: (ConclusionCheck & UndefinedPlace) | undefined
				for (let more: unknown = TRUE; ;) {
					const checked = await under(more === TRUE ? assume : allOf([assume, more]))
					cost += checked.cost
					first ??= checked
					if (checked.verdict.status !== 'counterexample') return first
					if (!checked.elsewhere) return checked
					more = avoidUndefined(world, checked.elsewhere, avoided)
					if (more === undefined) return first
				}
			}
			const own = ({ verdict, elsewhere }: ConclusionCheck & UndefinedPlace): boolean => verdict.status === 'counterexample' && !elsewhere
			const certain = await look(given.certain)
			if (own(certain) || certain.verdict.status === 'incomplete') return { ...certain, cost }
			for (const part of given.open) {
				const found = await look(part.predicate)
				if (found.verdict.status === 'counterexample' && own(found)) return { verdict: { status: 'incomplete', reason: `${part.why}; there, ${found.undefinedBy ?? 'evaluation fails'} for ${show(world, found.verdict.inputs)}` }, cost }
			}
			return { ...certain, cost }
		})
	}
}

// ---- 診斷 ----

export const foundBy = (found: 'proof' | 'sample') => found === 'proof' ? 'the proof layer' : 'sampling'

/** 一個操作的兩個 `effect` 比對的診斷（位置是 `/outcomes/<i>`，`target` 是名詞）；超過主張數量的上限的列成檢查沒有完成。 */
export async function effectConflictFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver, gate: ClaimGate = claimGate('wait')): Promise<readonly ConclusionFinding[]> {
	const operation = world.operation(operationId)
	if (!operation) return []
	const findings: ConclusionFinding[] = []
	for (const subject of effectConflictSubjects(world, operationId)) {
		const path = `/outcomes/${subject.position}`
		const outcome = operation.outcomes.find(item => item.id === subject.outcome)!
		const shown = world.keyOf(subject.noun) ?? subject.noun
		const look = gate.look(world, { kind: 'effect', operation: subject.operation, outcome: subject.outcome, noun: subject.noun }, { node: operationId, path, target: subject.noun })
		if (withoutResult(look)) continue
		if (look === 'skipped') {
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'effect.conflict_check_incomplete', path, target: subject.noun, message: `${claimLimitText()}, so the effects of the outcome ${outcome.key} on ${shown} were not compared (11 §7.4, D464).`, sampling: { claim: 'effect', budgetExhausted: true } })
			continue
		}
		const checked = await checkEffectConflict(world, subject, lifecycles)
		const verdict = checked.verdict
		if (verdict.status === 'counterexample') {
			const [left, right] = verdict.pair!
			findings.push({
				level: 'advisory',
				kind: 'knownContradiction',
				code: 'effect.conflict',
				path,
				target: subject.noun,
				message: `For inputs that select the outcome ${outcome.key}, the effect at ${left.effect.path} of the Rule ${left.rule} and the effect at ${right.effect.path} of the Rule ${right.rule} compute different values of ${shown}: ${show(world, verdict.inputs)} (found by ${foundBy(verdict.found)}; 11 §7.4, D464, D495).`,
				sampling: { claim: 'effect', inputs: verdict.inputs, ...(verdict.followUp ? { followUp: verdict.followUp } : {}), minimal: verdict.minimal, found: verdict.found },
			})
		}
		else if (verdict.status === 'incomplete') {
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'effect.conflict_check_incomplete', path, target: subject.noun, message: `The effects of the outcome ${outcome.key} on ${shown} were not compared: ${verdict.reason} (11 §7.4, D464, D495).`, sampling: { claim: 'effect', ...settledIf(verdict.settled === true) } })
		}
	}
	return findings
}

/** 一條 Rule 的 `effect` 會不會讀到沒給的值、求不求得出值（{@link effectFailedFindings}）的診斷（位置是 `/expression/effects/<i>`，`target` 是結果）；超過主張數量的上限的列成檢查沒有完成。證不出又沒有反例時不報（D360），別的失敗擋著、問不出有沒有時是檢查沒有完成。 */
export async function effectValueFindings(world: ExpressionWorld, ruleId: string, lifecycles: LifecycleDomainResolver, gate: ClaimGate = claimGate('wait')): Promise<readonly ConclusionFinding[]> {
	const findings: ConclusionFinding[] = []
	for (const subject of effectValueSubjects(world, ruleId)) {
		const outcomeKey = world.outcome(subject.outcome)?.outcome.key ?? subject.outcome
		const base = { level: 'advisory' as const, path: subject.effect.path, target: subject.outcome }
		const look = gate.look(world, { kind: 'effectValues', rule: ruleId, index: subject.effect.index }, { node: ruleId, path: subject.effect.path, target: subject.outcome })
		if (withoutResult(look)) continue
		if (look === 'skipped') {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'effect.value_check_incomplete', message: `${claimLimitText()}, so whether this effect of the outcome ${outcomeKey} always has a value was not checked (11 §6, D498, D540).`, sampling: { claim: 'effect', budgetExhausted: true } })
			continue
		}
		const { verdict, owner, unsettled, reported, tied, failed, ...place } = await checkEffectValues(world, subject, lifecycles)
		if (failed) findings.push(...effectFailedFindings(world, failed, base, outcomeKey, verdict.status === 'incomplete' || unsettled !== undefined || tied?.verdict.status === 'incomplete' || tied?.unsettled !== undefined))
		const unanswered = verdict.status === 'incomplete' || (verdict.status === 'sampled' && unsettled !== undefined)
		// 沒有檢查完只列一筆；已經找到其中一種時，另一種問不出來不列（和公式相同，`expression-sampling.ts` 檔頭）。
		if (tied) findings.push(...effectTiedFindings(world, tied, base, outcomeKey).filter(finding => finding.kind !== 'checkIncomplete' || !(unanswered || verdict.status === 'counterexample')))
		if (unanswered && tied?.verdict.status === 'counterexample') continue
		if (unanswered) {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'effect.value_check_incomplete', message: `Whether this effect of the outcome ${outcomeKey} ${ABSENT_READ} was not settled: ${unsettled ?? (verdict as Extract<ConclusionVerdict, { status: 'incomplete' }>).reason} (11 §6, D498).`, sampling: { claim: 'effect' } })
			continue
		}
		if (verdict.status !== 'counterexample' || reported) continue
		findings.push({
			...base,
			kind: 'unfinished',
			code: 'effect.value_absent',
			message: `For inputs that select the outcome ${outcomeKey}, this effect ${absentText(place)}, or gives none to a noun or field that always has one: ${show(world, verdict.inputs)}${owner === undefined ? '' : ` (in ${owner})`}, so the value after the operation has no answer. ${absentFix(place)} (found by ${foundBy(verdict.found)}; 11 §2, §7.4, D498).`,
			...missingOf(place),
			sampling: { claim: 'effect', inputs: verdict.inputs, minimal: verdict.minimal, found: verdict.found },
		})
	}
	return findings
}

/** {@link effectValueFindings} 的求不出值（`effect.evaluation_failure`，D540），比照 `formula.evaluation_failure`。`open`：另外兩種已經有沒查完的，沒有完成只列一筆。 */
function effectFailedFindings(world: ExpressionWorld, { verdict, undefinedBy, elsewhere }: ConclusionCheck & UndefinedPlace, base: Readonly<{ level: 'advisory'; path: string; target: string }>, outcomeKey: string, open: boolean): readonly ConclusionFinding[] {
	if (verdict.status === 'incomplete')
		return open ? [] : [{ ...base, kind: 'checkIncomplete', code: 'effect.value_check_incomplete', message: `Whether this effect of the outcome ${outcomeKey} always has a value was not settled: ${verdict.reason} (11 §7.4, D540).`, sampling: { claim: 'effect', ...settledIf(verdict.settled === true) } }]
	if (verdict.status !== 'counterexample' || elsewhere) return []
	return [{
		...base,
		kind: 'unfinished',
		code: 'effect.evaluation_failure',
		message: `For inputs that select the outcome ${outcomeKey}, evaluating this effect fails: ${undefinedBy ?? 'evaluation fails'} for ${show(world, verdict.inputs)}, so the value after the operation has no answer. ${DIVISION_FIX}, or refuse such inputs with a condition when the requirement does (found by ${foundBy(verdict.found)}; 11 §7.4, D540).`,
		sampling: { claim: 'effect', inputs: verdict.inputs, minimal: verdict.minimal, found: verdict.found },
	}]
}

/** {@link effectValueFindings} 的並列（`effect.order_tied`，D498 (2)）；沒有完成的和沒給的值用同一個診斷碼。 */
function effectTiedFindings(world: ExpressionWorld, { verdict, owner, unsettled, reported }: EffectFailureCheck, base: Readonly<{ level: 'advisory'; path: string; target: string }>, outcomeKey: string): readonly ConclusionFinding[] {
	if (verdict.status === 'incomplete' || (verdict.status === 'sampled' && unsettled !== undefined))
		return [{ ...base, kind: 'checkIncomplete', code: 'effect.value_check_incomplete', message: `Whether this effect of the outcome ${outcomeKey} ${TIED_READ} was not settled: ${unsettled ?? (verdict as Extract<ConclusionVerdict, { status: 'incomplete' }>).reason} (11 §6, D498).`, sampling: { claim: 'effect' } }]
	if (verdict.status !== 'counterexample' || reported) return []
	return [{
		...base,
		kind: 'unfinished',
		code: 'effect.order_tied',
		message: `For inputs that select the outcome ${outcomeKey}, this effect ${TIED_READ}: ${show(world, verdict.inputs)}${owner === undefined ? '' : ` (in ${owner})`}, so the value after the operation has no answer. ${TIED_FIX} (found by ${foundBy(verdict.found)}; 11 §2, §7.4, D498).`,
		sampling: { claim: 'effect', inputs: verdict.inputs, minimal: verdict.minimal, found: verdict.found },
	}]
}

/** 一條 Rule 的錨在操作上的 invariant 的診斷（位置是 `/anchors/<i>`，`target` 是 Predicate）；超過主張數量的上限的列成檢查沒有完成。 */
export async function invariantProofFindings(world: ExpressionWorld, ruleId: string, lifecycles: LifecycleDomainResolver, gate: ClaimGate = claimGate('wait')): Promise<readonly ConclusionFinding[]> {
	const findings: ConclusionFinding[] = []
	for (const index of anchorsOf(world.rule(ruleId)?.data ?? {}).keys()) {
		const subject = invariantSubject(world, ruleId, index)
		if (!subject) continue
		const path = `/anchors/${index}`
		const outcomeKey = world.outcome(subject.outcome)?.outcome.key ?? subject.outcome
		const predicateKey = world.keyOf(subject.predicate) ?? subject.predicate
		const base = { level: 'advisory' as const, path, target: subject.predicate }
		const look = gate.look(world, { kind: 'invariant', rule: ruleId, index }, { node: ruleId, path, target: subject.predicate })
		if (withoutResult(look)) continue
		if (look === 'skipped') {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'anchor.invariant_proof_incomplete', message: `${claimLimitText()}, so the Predicate ${predicateKey} was not checked after the effects of the outcome ${outcomeKey} (11 §7.4, D464).`, sampling: { claim: 'invariant', definition: subject.predicate, budgetExhausted: true } })
			continue
		}
		const checked = await checkOperationInvariant(world, subject, lifecycles)
		const verdict = checked.verdict
		// 沒有「操作前滿足」的前提時，訊息也不提。
		const assumed = invariantPremise(world, subject) === 'before'
		if (verdict.status === 'counterexample') {
			findings.push({
				...base,
				kind: 'knownContradiction',
				code: 'anchor.effect_breaks_invariant',
				message: `For inputs that select the outcome ${outcomeKey}${assumed ? ` and satisfy the Predicate ${predicateKey} before the operation, the effects of the outcome make it false after` : `, the effects of the outcome make the Predicate ${predicateKey} false after`}: ${show(world, shownInputs(verdict.inputs, invariantReadsOnlyAfter(world, subject)))}${verdict.followUp ? ` become ${show(world, verdict.followUp)}` : ''} (found by ${foundBy(verdict.found)}; 11 §7.4, D361, D464, D495).`,
				sampling: { claim: 'invariant', definition: subject.predicate, inputs: verdict.inputs, ...(verdict.followUp ? { followUp: verdict.followUp } : {}), minimal: verdict.minimal, found: verdict.found },
			})
		}
		else if (verdict.status === 'incomplete') {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'anchor.invariant_proof_incomplete', message: `The Predicate ${predicateKey} was not checked after the effects of the outcome ${outcomeKey}: ${verdict.reason} (11 §7.4, D464, D495).`, sampling: { claim: 'invariant', definition: subject.predicate, ...settledIf(verdict.settled === true) } })
		}
		else if (verdict.status === 'vacuous') {
			findings.push({ ...base, kind: 'unfinished', code: 'anchor.invariant_vacuous', message: `No valid input ${assumed ? `both selects the outcome ${outcomeKey} and satisfies the Predicate ${predicateKey} before the operation` : `selects the outcome ${outcomeKey}`} (proved), so the invariant after the outcome checks nothing (11 §7.4, D360, D464, D495).`, sampling: { claim: 'invariant', definition: subject.predicate } })
		}
		else if (verdict.status === 'skipped' && verdict.fix !== undefined) {
			findings.push({ ...base, kind: 'unfinished', code: 'anchor.invariant_not_checked', message: `Whether the Predicate ${predicateKey} holds after the outcome ${outcomeKey} was neither proved nor sampled: ${verdict.detail}. ${verdict.unset === undefined ? verdict.fix : changesFix(world, verdict.unset)} (11 §7.4, D530).`, sampling: { claim: 'invariant', definition: subject.predicate } })
		}
	}
	return findings
}
