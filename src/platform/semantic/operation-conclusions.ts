import { checkExpression, proveExpression, type ExpressionCheckResult, type ExpressionSampleCounts } from 'bedrock/expression'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic } from '../../domain/validation'
import { anchorsOf, isOperationAnchor } from './anchors'
import { activeProofLimits } from './check-limits'
import { columnSourceKind, columnSourceTarget, localDefinitionTypes, validateDecisionTable, type StoredCell, type StoredColumnSource, type StoredCondition, type StoredDecisionTable, type StoredInterval, type ValueType } from './decision-table'
import { checkDecisionTable, type DecisionTableCheck, type LifecycleDomainResolver } from './decision-table-check'
import type { StoredRegion } from './decision-table-compile'
import { definedByOf } from './defined-by'
import { definitionGraph } from './definition-graph'
import { closureOf, compileDefinitions, inputsBack, type Closure, type StateVariable } from './expression-compile'
import { walkProperty, type ExpressionReference, type RuleEffect } from './expression-format'
import type { SampledInputs, SamplingDetail } from './expression-sampling'
import { worldOutputs, type ExpressionWorld, type WorldDecisionTable, type WorldOperation } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'
import type { StoredNounType } from './noun-type'
import type { StoredOutcome, StoredOutcomeEvent } from './operation'
import { operationOutcomeRegions, type OutcomeRegions } from './operation-composition'
import { firstUnavailable, lifecycleReach, replacementsFrom, resolveUnavailable, type EventAvailability, type LifecycleReach } from './operation-lifecycle'
import { operationAnchoredRules } from './operation-under-test'

/**
 * 結論衝突的比對（建模擴充第 7 步；11 §7.4「建模擴充的新檢查」〔共識：D464 (2)、D495〕，D361）：模型上（不只是例子列）的兩種已知矛盾。
 *
 * - **兩個 `effect` 不一致**（`effect.conflict`）：同一個操作、同一個結果，有好幾條 Rule 的 `effect` 改同一個名詞。前提是合成選到這個結果的情況（D495 (1)），在
 *   前提下找得到讓兩個運算式值不同的輸入就是已知矛盾。兩個運算式在操作前的值上直接比（不經 `followUp`：算出的值超出名詞範圍也照樣比）；純量名詞比兩個值，list 名詞
 *   以欄位為單位（D495 (2)），只比兩個都用 `map` 改的欄位：`forall` 每一筆，兩個 `map` 算出的欄位值相同。好幾個 `effect` 時每一對都比（只比共同欄位的相等不會
 *   遞移）。enum 和集合先放寬成完整值域再比（{@link sameValueOf}）。每個（結果、名詞）一筆，位置是操作的 `/outcomes/<i>`，`target` 是名詞。
 * - **`effect` 違反同一個結果的 invariant**（`anchor.effect_breaks_invariant`）：錨在操作上的 invariant 錨點，前提是合成選到這個結果的情況，再加上操作前的值滿足
 *   invariant；`followUp` 是這個結果的全部 `effect`（`changes` 列的、Predicate 讀得到的名詞，好幾個 `effect` 改同一個 list 時照欄位合併），`holds` 是 invariant 的 Predicate 讀操作後的值
 *   （D361 的 `run: "followUp"`，D464 (2)）；沒有 `effect` 時操作後的值就是操作前的值。位置是 invariant Rule 的 `/anchors/<i>`。
 *
 * **前提**（{@link outcomePremise}，D495 (1)；D463 (3)、D493 (2)、D494）：每個決策表選到的結果 Y 的區域（合成後的 `first` 表，`operationOutcomeRegions` 的
 * `selected`）轉成 Predicate，再加上 Y 最後換成這個結果的狀態條件（{@link selectionStates}：Y 的事件依序都可用時是 Y，不可用時換成 `whenUnavailable`；條件寫成
 * 操作之前的快照 `{ state, in }`），各個 Y 取聯集：這是**確定**選到這個結果的部分。另外有一部分求不出是不是它時（{@link OutcomePremise} 的 `open`：好幾個 `success` 時沒有表決定的
 * 輸入可能選到或換到它、表互相矛盾、換結果遇到循環或沒有 `whenUnavailable` 而它可能就是選到的那個、Lifecycle 讀不到、組合太多），確定的部分照樣查：那裡的反例算得出不同的值，是已知矛盾
 * （D464 (2)、D472）；沒有反例才是檢查沒有完成，不算證明，也不報 `anchor.invariant_vacuous`。區域的寫法：Predicate 欄換成那個 Predicate（比 18 §2.1 各自獨立取值
 * 的假設更精確）；名詞、公式、決策表輸出的欄換成比較；別的 Lifecycle 的狀態欄換成 `{ state, in }`；只有文字的錨點投影掉（任何值都可能）。`source: "environment"`
 * 的結果不受區域限制，操作的合成算不出時也一樣確定。證明裡讀到的決策表輸出照表算（{@link outputFacts}，D468；只對操作前的值成立），表沒有單一答案的輸入（缺口、互相矛盾）和合成求不出一樣處理（{@link undecidedIn}），由輸出算出的名詞
 * （`definedBy: { output }`）就是那個輸出（{@link computedNouns}），讀到的 Lifecycle 狀態變數只取可達的狀態（D355：只看列經過的快照）。反例要是真的：同一份 Lifecycle 的好幾個
 * member 落在走不到的組合時不算（{@link unreachableStates}），可達快照列不出來時是檢查沒有完成。
 *
 * **結果**（〔推得：D312、D347、D360、D361、D368、D472、D483 (3)、D491 (1)〕）：證明成立不報診斷（invariant 的證據層級升到證明）；證明層找到的反例是已知矛盾，抽樣找到的
 * 一樣是已知矛盾，只擋 G2（`sampling.found`）；抽樣沒有反例時 invariant 的層級是抽樣通過；沒有完成是檢查沒有完成（D 級）；前提證明了永遠不成立時，invariant 是未完成
 * （`anchor.invariant_vacuous`，比照 `property.vacuous`），兩個 `effect` 的比對不報（這個結果永遠不會被選到，合成的檢查另外報）。讀到的決策表輸出每個輸入都有值、
 * 只是分析超過預算寫不出是哪個時，反例可能不是真的，改報檢查沒有完成。
 *
 * **不證的情況**（層級維持例子一致，不另外報）：invariant 讀到這個結果 `changes` 列了、卻沒有 `effect` 的名詞（「已表達、模型不可驗」）；讀到這個結果觸發或建立的
 * Lifecycle 的狀態（操作後的狀態不是名詞值的函數）；讀到的決策表輸出（遞移，包括由輸出算出的名詞）讀這個結果 `changes` 的名詞或它觸發、建立的 Lifecycle，或名詞的定義算不出來（證明裡的輸出是操作前的值，
 * `effect` 之後不重算，D468）；讀到兩個 `effect` 已知不一致的名詞（矛盾另外報，D355 (3)）。
 *
 * 結果依世界、Lifecycle 解析器快取，預算由呼叫端照 `cost` 扣（和 `expression-sampling.ts` 相同）。
 */

export type ConclusionFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind; target?: string; sampling: SamplingDetail }>

/** 一次檢查的結果。 */
export type ConclusionVerdict =
	| Readonly<{ status: 'proved' }>
	| Readonly<{ status: 'sampled'; counts: ExpressionSampleCounts }>
	| Readonly<{ status: 'counterexample'; found: 'proof' | 'sample'; inputs: SampledInputs; followUp?: SampledInputs; minimal: boolean; pair?: readonly [EffectRef, EffectRef] }>
	/** `certain`：確定選到這個結果的情況查完了、沒有反例，沒有完成的只有求不出的部分（D495 (1)）。 */
	| Readonly<{ status: 'incomplete'; reason: string; certain?: true }>
	| Readonly<{ status: 'vacuous' }>
	| Readonly<{ status: 'skipped'; reason: 'unverifiable' | 'state' | 'conflict'; detail: string }>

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

const TRUE = Object.freeze({ op: 'eq', args: [{ literal: { type: 'boolean', value: true } }, { literal: { type: 'boolean', value: true } }] })
const FALSE = Object.freeze({ op: 'not', args: [TRUE] })

const allOf = (parts: readonly unknown[]): unknown => parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { op: 'all', args: parts }
const anyOf = (parts: readonly unknown[]): unknown => parts.length === 0 ? FALSE : parts.length === 1 ? parts[0] : { op: 'any', args: parts }
const notOf = (part: unknown): unknown => ({ op: 'not', args: [part] })

/**
 * 合成選到一個結果的情況寫成的 Predicate（存放的格式）：`predicate` 是確定選到它的情況（沒有時是不受限）；`open` 是還有一部分情況求不出是不是選到它的原因
 * （D495 (1)）。確定的部分找到的反例是真的；確定的部分沒有反例、`open` 又有值時，是檢查沒有完成。`ordered` 是同一個條件照合成的列的順序寫（自己的一列成立、前面的列都不
 * 成立），讀到的決策表輸出求不出時用它分出確定的部分（{@link certainly}）。`incomplete` 是操作本身解析不到。
 */
export type OutcomePremise = Readonly<{ status: 'complete'; predicate?: unknown; ordered?: unknown; open?: string }> | Readonly<{ status: 'incomplete'; reason: string }>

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
	const composed = await operationOutcomeRegions(world, operationId, lifecycles)
	// 合成算不出（表不合法、超過預算）時，只有外部決定的結果的區域是確定的（不受限，D463 (3)）；其他結果都可能被選到。
	const known: Pick<Extract<OutcomeRegions, { status: 'complete' }>, 'columns' | 'selected' | 'rows' | 'infeasible'> = composed.status === 'complete'
		? composed
		: { columns: new Map(), selected: new Map(operation.outcomes.filter(outcome => outcome.source === 'environment').map(outcome => [outcome.id, [{}]])), rows: [], infeasible: [] }
	/** 合成沒有決定、可能選到的結果和原因。 */
	const undecided = new Map<string, string>()
	if (composed.status !== 'complete') for (const outcome of operation.outcomes) if (outcome.source !== 'environment') undecided.set(outcome.id, composed.reason)
	if (composed.status === 'complete') {
		if (composed.undecided.length > 0) for (const outcome of operation.outcomes) if (outcome.kind === 'success') undecided.set(outcome.id, 'no decision table decides between the success outcomes for some inputs (D463)')
		for (const outcome of composed.contested) if (!undecided.has(outcome)) undecided.set(outcome, 'the decision tables of the operation give different outcomes for the same inputs (D463)')
	}
	const routes = selectionStates(world, operation, outcomeId, { selected: outcome => (known.selected.get(outcome) ?? []).length > 0, undecided })
	const open = routes.open === undefined ? {} : { open: routes.open }
	const parts: unknown[] = []
	const ordered: unknown[] = []
	for (const [outcome, state] of routes.states) {
		const boxes: unknown[] = []
		let whole = false
		for (const box of known.selected.get(outcome) ?? []) {
			const predicate = boxPredicate(known.columns, box)
			if (predicate === undefined) whole = true
			else boxes.push(predicate)
		}
		if (!whole && boxes.length === 0) continue
		const region = whole ? undefined : boxes.length === 1 ? boxes[0] : { op: 'any', args: boxes }
		// 每一個輸入都確定選到這個結果（表讀到的輸出不論是什麼值都一樣）：沒有求不出的部分。
		if (region === undefined && state === undefined) return { status: 'complete' }
		const both = (selected: unknown) => allOf([...(selected === undefined ? [] : [selected]), ...(state === undefined ? [] : [state])])
		parts.push(both(region))
		ordered.push(both(region === undefined ? undefined : orderedPredicate(known, outcome)))
	}
	return { status: 'complete', predicate: anyOf(parts), ordered: anyOf(ordered), ...open }
}

/** 合成的列選到一個結果的條件（{@link OutcomeRegions} 的 `rows`）：自己的一列成立、前面的列和不可能的組合都不成立。讀只有文字的錨點的列可以當成不成立（任何值都可能）。 */
function orderedPredicate(composed: Pick<Extract<OutcomeRegions, { status: 'complete' }>, 'columns' | 'rows' | 'infeasible'>, outcome: string): unknown {
	const own = composed.rows.filter(row => row.outcome === outcome).map(row => boxPredicate(composed.columns, row.box) ?? TRUE)
	const before = composed.rows.slice(0, composed.rows.findIndex(row => row.outcome === outcome)).map(row => row.box)
	const readsText = (box: StoredRegion[number]) => Object.keys(box).some(name => composed.columns.get(name)?.source.kind === 'text')
	return allOf([anyOf(own), ...[...before, ...composed.infeasible].filter(box => !readsText(box)).map(box => notOf(boxPredicate(composed.columns, box) ?? TRUE))])
}

/** 好幾份 Lifecycle 的快照類別組合起來最多幾種（超過時換結果的部分求不出，檢查沒有完成）。 */
const MAX_SNAPSHOT_COMBINATIONS = 256

/** 一份 Lifecycle 的可達快照照「每個結果的事件從這裡依序走到哪裡停下」分成的一類。 */
type SnapshotClass = Readonly<{ rows: readonly number[]; stops: ReadonlyMap<string, number> }>

type CompleteReach = Extract<LifecycleReach, { status: 'complete' }>

/** 決策表怎麼選結果：確定選到的結果，和可能選到但合成沒有決定的結果（`undecided`，結果 → 沒有決定的原因）。 */
type TableSelection = Readonly<{ selected: (outcome: string) => boolean; undecided: ReadonlyMap<string, string> }>

/**
 * 選到 `target` 的路（D463 (3)、D493 (2)、D494）：每個決策表選到的結果 Y 在哪些操作之前的快照最後變成 `target`。`states` 是 Y → 那些快照寫成的狀態條件
 * （`{ state, in }`；undefined 是全部可達的快照，沒有列出的 Y 不會確定變成 `target`）；`open` 是有一部分情況求不出是不是選到 `target` 的原因。
 *
 * 換結果的規則和例子列共用 {@link resolveUnavailable}：Y 的事件照 D494 依序判斷（同一份 Lifecycle 照 `events` 的順序走；`creates` 這份 Lifecycle 時從初始狀態，
 * D493 (3)），都可用時是 Y；有不可用的照 D493 (2) 換成 `whenUnavailable` 裡在 `outcomes` 順序最前面的，換成的結果再照同一條規則判斷。
 *
 * 每個 Y 各自判斷，只看它照 `whenUnavailable` 走得到的結果的 Lifecycle；決策表不會選到的結果不看。所以一個 Y 求不出（Lifecycle 讀不到、組合太多）不影響別的 Y
 * 確定的部分，也不影響走不到的 `target`。
 *
 * 求不出的部分照 D495 (1) 是檢查沒有完成，但只在 `target` 可能真的是選到的那個時（`resolveUnavailable` 的 `among`）：循環上的結果、最後那個缺 `whenUnavailable` 的
 * 結果；已經確定換掉的結果不算（D493 (2)）。合成沒有決定的結果（{@link TableSelection}）在某個快照是、或換成 `target` 時同樣是求不出。
 */
function selectionStates(world: ExpressionWorld, operation: WorldOperation, target: string, tables: TableSelection): Readonly<{ states: ReadonlyMap<string, unknown>; open?: string }> {
	const keyOf = (id: string) => operation.outcomes.find(outcome => outcome.id === id)?.key ?? id
	const states = new Map<string, unknown>()
	let open: string | undefined
	for (const start of operation.outcomes) {
		const undecided = tables.undecided.get(start.id)
		if (undecided === undefined && !tables.selected(start.id)) continue
		if (!replacementsFrom(operation, [start.id]).has(target)) continue
		const found = selectionFrom(world, operation, start, target)
		if (undecided !== undefined && (found.reached || found.open !== undefined)) open ??= `${undecided}, and the outcome ${keyOf(target)} may be selected there${start.id === target ? '' : ` (${keyOf(start.id)} replaced by it)`}`
		if (found.open !== undefined) open ??= found.open
		if (found.reached) states.set(start.id, found.state)
	}
	return { states, ...(open === undefined ? {} : { open }) }
}

/** 決策表選到 `start` 時，哪些操作之前的快照確定變成 `target`（`reached` 是有這種快照，`state` 是它們的條件，全部時是 undefined）和求不出的原因。 */
type RouteSelection = Readonly<{ reached: boolean; state?: unknown; open?: string }>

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
			if (!kept) return { reached: false, open: reason }
			// `target` 自己的事件都有換成的結果、換掉之後又回不來時，其他快照確定不是它。
			const events = start.events ?? []
			const settled = events.every(event => event.whenUnavailable !== undefined && operation.outcomes.some(outcome => outcome.id === event.whenUnavailable) && !unreadable.has(event.lifecycleId))
				&& !replacementsFrom(operation, events.flatMap(event => event.whenUnavailable ?? [])).has(target)
			return settled ? kept : { ...kept, open: kept.open ?? reason }
		}
	}

	const eventName = (event: StoredOutcomeEvent) => `the event ${event.event} of the Lifecycle ${shownLifecycle(event.lifecycleId)}`
	const picked: number[][] = []
	const combination: number[] = []
	let open: string | undefined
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
		else if (resolved.among.includes(target)) open ??= `which outcome is selected cannot be resolved in some states before the operation (${resolved.reason}), and the outcome ${keyOf(target)} may be the one selected (D493 (2), D495 (1))`
	}
	visit(0)
	const unsolved = open === undefined ? {} : { open }
	if (kept) return { ...kept, ...unsolved }
	if (picked.length === 0) return { reached: false, ...unsolved }
	if (picked.length === combinations) return { reached: true, ...unsolved }
	const options: unknown[] = []
	for (const choice of picked) {
		const parts: unknown[] = []
		for (const [depth, lifecycleId] of stateful.entries()) {
			const predicate = snapshotPredicate(world, lifecycleId, reaches.get(lifecycleId)!, classes.get(lifecycleId)![choice[depth]!]!.rows)
			if (typeof predicate === 'string') return { reached: false, open: predicate }
			if (predicate !== undefined) parts.push(predicate)
		}
		options.push(allOf(parts) ?? TRUE)
	}
	return { reached: true, state: options.length === 1 ? options[0] : { op: 'any', args: options }, ...unsolved }
}

/** 一個結果的事件在哪些操作之前的快照依序都可用（D494；它 `creates` 的 Lifecycle 從初始狀態判斷，D493 (3)）。有事件的 Lifecycle 讀不到時沒有確定的快照。 */
function keptStates(world: ExpressionWorld, outcome: StoredOutcome, reaches: ReadonlyMap<string, CompleteReach>): RouteSelection {
	const parts: unknown[] = []
	for (const lifecycleId of [...new Set((outcome.events ?? []).map(event => event.lifecycleId))].sort()) {
		const reach = reaches.get(lifecycleId)
		if (!reach) return { reached: false }
		const events = (outcome.events ?? []).filter(event => event.lifecycleId === lifecycleId).map(event => event.event)
		const available = (at: number) => firstUnavailable(reach, at, events) === events.length
		if (outcome.creates === lifecycleId) {
			if (!available(0)) return { reached: false }
			continue
		}
		const rows = [...reach.rows.keys()].filter(available)
		if (rows.length === 0) return { reached: false }
		const predicate = snapshotPredicate(world, lifecycleId, reach, rows)
		if (typeof predicate === 'string') return { reached: false, open: predicate }
		if (predicate !== undefined) parts.push(predicate)
	}
	const state = allOf(parts)
	return { reached: true, ...(state === undefined ? {} : { state }) }
}

/**
 * 一份 Lifecycle 的一組可達快照寫成的狀態條件（`{ state, in }`）：全部的快照是 undefined；只有一個 member 時是一個 `{ state, in }`，好幾個 member 時是每個快照
 * 各個 member 的狀態都相同；可達的快照超過 {@link MAX_SNAPSHOT_COMBINATIONS} 個時只列分得開這一組和其他快照的 member（事件讀到的那幾個），免得條件超過定義的大小上限，
 * 還是太多時寫不出，回傳原因。模型只有 FSM 和組合，每個快照的 member 都一樣（不變量）；不一樣時寫不出精確的條件，回傳原因，只是防禦，現在的模型走不到。
 */
function snapshotPredicate(world: ExpressionWorld, lifecycleId: string, reach: Extract<LifecycleReach, { status: 'complete' }>, rows: readonly number[]): unknown {
	if (rows.length === reach.rows.length) return undefined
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
	return options.length === 1 ? options[0] : { op: 'any', args: options }
}

/** 一欄讀什麼和它的型別（合成的表和決策表的欄共用）。 */
type ColumnSource = Readonly<{ source: Readonly<{ kind: string; target: string; member?: readonly string[] }>; type: ValueType }>

/** 區域的一個方塊寫成 Predicate；不受任何欄限制時是 undefined。 */
function boxPredicate(columns: ReadonlyMap<string, ColumnSource>, box: StoredRegion[number]): unknown {
	const parts: unknown[] = []
	for (const [name, cell] of Object.entries(box)) {
		const column = columns.get(name)
		const part = column === undefined ? undefined : cellPredicate(column, cell)
		if (part !== undefined) parts.push(part)
	}
	return allOf(parts)
}

/** 區域（好幾個方塊）寫成 Predicate；有不受限的方塊時是 undefined，沒有方塊時是永遠不成立。 */
function regionPredicate(columns: ReadonlyMap<string, ColumnSource>, region: StoredRegion): unknown {
	const boxes: unknown[] = []
	for (const box of region) {
		const predicate = boxPredicate(columns, box)
		if (predicate === undefined) return undefined
		boxes.push(predicate)
	}
	return boxes.length === 0 ? FALSE : boxes.length === 1 ? boxes[0] : { op: 'any', args: boxes }
}

/** 一格寫成 Predicate；只有文字的錨點的欄、操作欄（任何值都可能）是 undefined。 */
function cellPredicate(column: ColumnSource, cell: StoredCell): unknown {
	const source = column.source
	const conditions: readonly StoredCondition[] = Array.isArray(cell) ? cell : [cell as StoredCondition]
	if (source.kind === 'text' || source.kind === 'operation') return undefined
	if (source.kind === 'lifecycle') {
		const states = conditions.filter((item): item is string => typeof item === 'string')
		return { state: { lifecycleId: source.target, ...(source.member && source.member.length > 0 ? { member: source.member } : {}) }, in: states }
	}
	if (source.kind === 'predicate') {
		const options = conditions.filter((item): item is boolean => typeof item === 'boolean')
		if (options.includes(true) && options.includes(false)) return undefined
		return options[0] === false ? { op: 'not', args: [{ predicate: source.target }] } : { predicate: source.target }
	}
	const node = source.kind === 'formula' ? { formula: source.target } : source.kind === 'output' ? { output: source.target } : { noun: source.target }
	const options = conditions.map(item => conditionPredicate(node, column.type, item))
	return options.length === 1 ? options[0] : { op: 'any', args: options }
}

function conditionPredicate(node: unknown, type: ValueType, condition: StoredCondition): unknown {
	if (typeof condition === 'boolean') return { op: 'eq', args: [node, { literal: { type: 'boolean', value: condition } }] }
	if (typeof condition === 'string') {
		if (type.type === 'enum') return { op: 'eq', args: [node, { literal: { type: 'enum', value: condition } }] }
		return { op: 'eq', args: [node, numericLiteral(type, condition)] }
	}
	const interval = condition as StoredInterval
	const parts = (['gt', 'gte', 'lt', 'lte'] as const).flatMap(op => interval[op] === undefined ? [] : [{ op, args: [node, numericLiteral(type, interval[op]!)] }])
	return parts.length === 0 ? TRUE : parts.length === 1 ? parts[0] : { op: 'all', args: parts }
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
 * - `undecided`：表沒有單一答案的輸入（缺口，和給這個輸出不同值的重疊），那裡輸出求不出（D495 (1)）；`why` 是原因。表不合法、有操作欄（只在受測的操作裡有值）、在循環上，
 *   或分析沒有完成、有沒有缺口和矛盾不知道（或知道有、列不出在哪裡）時是全部的輸入，沒有 `constraint`。
 * - `free`：分析超過預算、但知道表沒有缺口也沒有矛盾：每個輸入都有值，只是寫不出是哪個，輸出當成自由的值（證明成立照樣成立，反例可能不是真的）。
 */
type OutputFacts = Readonly<{ constraint?: unknown; undecided?: unknown; why?: string; free?: string }>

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
	const region = (boxes: StoredRegion) => regionPredicate(columns, boxes) ?? TRUE
	const gaps = analysis.gaps ?? []
	const contradicted = groups.filter(group => group.values.length > 1).flatMap(group => group.region)
	const undecided = gaps.length + contradicted.length === 0 ? undefined : region([...gaps, ...contradicted])
	const options = [
		...groups.filter(group => group.values.length === 1).map(group => allOf([conditionPredicate({ output: outputId }, type, group.values[0]!), region(group.region)])),
		...(undecided === undefined ? [] : [undecided]),
	]
	return { constraint: anyOf(options), ...(undecided === undefined ? {} : { undecided, why: `${shown} has no single answer for some inputs (${[...(gaps.length > 0 ? ['no rule answers them'] : []), ...(contradicted.length > 0 ? ['its rules contradict each other'] : [])].join('; ')})` }) }
}

/**
 * 讀到的名詞裡由決策表輸出算出的（`definedBy: { output }`，D468；名詞 → 輸出）：編譯時不能代換，留在閉包的名詞裡（`definition-graph.ts`），它的值就是那個輸出。
 * 只當型別的名詞不算。讀到的名詞的 `definedBy` 解析不到（目標、型別不對或在循環上，validate 另外報）時，它的值算不出來，`problem` 是原因。
 */
function computedNouns(world: ExpressionWorld, closure: Closure): Readonly<{ outputs: ReadonlyMap<string, string>; problem?: string }> {
	const graph = definitionGraph(world)
	const outputs = new Map<string, string>()
	let problem: string | undefined
	for (const noun of [...closure.nouns].sort()) {
		if (closure.typeOnly.has(noun) || definedByOf(world.noun(noun)?.data) === undefined) continue
		const computed = graph.computed(noun)
		if (computed?.kind === 'output') outputs.set(noun, computed.target)
		else if (!computed) problem ??= `the definition of the noun ${world.keyOf(noun) ?? noun} does not resolve (validate reports it)`
	}
	return { outputs, ...(problem === undefined ? {} : { problem }) }
}

/** 輸出的顯示名稱（`表.輸出`）。 */
function outputName(world: ExpressionWorld, outputId: string): string {
	const output = worldOutputs(world).get(outputId)
	return output ? `${output.table.key}.${output.key}` : outputId
}

/**
 * 決策表輸出讀的名詞、Lifecycle 和輸出（含給的這些；遞移：表讀的名詞、定義讀的名詞和狀態、表讀另一張表的輸出、由輸出算出的名詞）。表的欄、名詞的定義讀不出來時回傳原因。操作欄不算
 * （受測的操作不是名詞值）。
 */
function outputReads(world: ExpressionWorld, outputIds: Iterable<string>): Readonly<{ nouns: ReadonlySet<string>; lifecycles: ReadonlySet<string>; outputs: ReadonlySet<string> }> | Readonly<{ reason: string }> {
	const nouns = new Set<string>()
	const lifecycleIds = new Set<string>()
	const seen = new Set<string>()
	const queue = [...outputIds]
	while (queue.length > 0) {
		const id = queue.pop()!
		if (seen.has(id)) continue
		seen.add(id)
		const inputs = worldOutputs(world).get(id)?.table.table.inputs
		if (!Array.isArray(inputs)) return { reason: `the decision table of ${outputName(world, id)} does not resolve` }
		const references: ExpressionReference[] = []
		for (const [at, column] of inputs.entries()) {
			const source = isRecord(column) && isRecord(column.source) ? column.source as StoredColumnSource : undefined
			if (!source) return { reason: `a column of the decision table of ${outputName(world, id)} cannot be read` }
			const kind = columnSourceKind(source)
			const target = columnSourceTarget(source)
			if (kind === 'operation') continue
			if (kind === 'lifecycle') lifecycleIds.add(target)
			else if (kind === 'output') queue.push(target)
			else references.push({ path: `/inputs/${at}`, kind, target, definition: id })
		}
		const closure = closureOf(world, [], references)
		for (const noun of closure.nouns) if (!closure.typeOnly.has(noun)) nouns.add(noun)
		for (const noun of closure.substituted.keys()) nouns.add(noun)
		for (const output of closure.outputs) queue.push(output)
		const computed = computedNouns(world, closure)
		if (computed.problem !== undefined) return { reason: computed.problem }
		for (const output of computed.outputs.values()) queue.push(output)
		for (const variable of closure.states.values()) lifecycleIds.add(variable.lifecycleId)
	}
	return { nouns, lifecycles: lifecycleIds, outputs: seen }
}

/** 求不出的輸入（{@link OutputFacts} 的 `undecided`）和原因。 */
type Undecided = Readonly<{ predicate: unknown; why: string }>

/**
 * 一組引用在哪些輸入上求不出（D495 (1)）：讀到的決策表輸出（遞移：上游的表、由輸出算出的名詞）有任何一個沒有單一答案，或讀到定義算不出來的名詞。都求得出時是
 * undefined。照求值的規則（`examples-check.ts`）：讀到的值有一個求不出，整個 Predicate 或運算式就求不出，不看 `if`、`any` 會不會用到它。
 */
async function undecidedIn(world: ExpressionWorld, references: readonly ExpressionReference[], lifecycles: LifecycleDomainResolver): Promise<Undecided | undefined> {
	const closure = closureOf(world, [], references)
	const computed = computedNouns(world, closure)
	if (computed.problem !== undefined) return { predicate: TRUE, why: computed.problem }
	const reads = outputReads(world, [...closure.outputs, ...computed.outputs.values()])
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

/**
 * 一個條件確定成立（`holds` 是 false 時是確定不成立）的部分：三值邏輯，每個條件（Predicate、比較、狀態）讀到的值求不出時就是不知道，`any` 有一項確定成立就成立，`all` 有一項
 * 確定不成立就不成立。所以別的 Rule 讀的表有缺口時，不靠那張表就選到這個結果的輸入照樣是確定的（和例子列的合成一致：更前面的失敗確定時，後面求不出的不影響）。
 */
async function certainly(world: ExpressionWorld, node: unknown, holds: boolean, lifecycles: LifecycleDomainResolver): Promise<unknown> {
	const undecided = await undecidedIn(world, referencesOf({ holds: node }), lifecycles)
	const whole = holds ? node : notOf(node)
	if (undecided === undefined) return whole
	if (isRecord(node) && node.op === 'not' && Array.isArray(node.args)) return await certainly(world, node.args[0], !holds, lifecycles)
	if (isRecord(node) && (node.op === 'all' || node.op === 'any') && Array.isArray(node.args)) {
		const args: unknown[] = []
		for (const item of node.args) args.push(await certainly(world, item, holds, lifecycles))
		return { op: (node.op === 'all') === holds ? 'all' : 'any', args }
	}
	return allOf([whole, notOf(undecided.predicate)])
}

// ---- 證明（D361）----

const PROPERTY_NAME = 'operationConclusion'
const ASSUME_NAME = 'operationConclusionAssume'

type StoredConclusionProperty = Readonly<{ assume?: unknown; followUp?: Readonly<Record<string, unknown>>; holds: unknown }>

function referencesOf(property: StoredConclusionProperty): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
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
 * 不知道是不是真的，也沒有 `joint`。
 */
function unreachableStates(world: ExpressionWorld, closure: Closure, inputs: Readonly<Record<string, unknown>>): Readonly<{ reason: string; joint?: unknown }> | undefined {
	const byLifecycle = new Map<string, StateVariable[]>()
	for (const variable of closure.states.values()) byLifecycle.set(variable.lifecycleId, [...byLifecycle.get(variable.lifecycleId) ?? [], variable])
	for (const [lifecycleId, variables] of [...byLifecycle].sort(([a], [b]) => a < b ? -1 : 1)) {
		const model = world.lifecycle(lifecycleId)?.model
		const reach: LifecycleReach = model ? lifecycleReach(model) : { status: 'invalid' }
		const shown = world.keyOf(lifecycleId) ?? lifecycleId
		if (reach.status !== 'complete') return { reason: `the reachable states of the Lifecycle ${shown} ${reach.status === 'incomplete' ? 'go over the check budget' : 'cannot be listed (the model does not compile)'}, so the counterexample found may be in a state the Lifecycle never reaches (D355)` }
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
 * 證明和抽樣一個性質（存放的格式）在前提下成不成立。有些輸入求不出（D495 (1)）：合成求不出是不是這個結果（{@link OutcomePremise} 的 `open`），或前提、性質讀到的決策表輸出
 * 沒有單一答案（{@link undecidedIn}；`reads` 是性質沒有寫、但也要求得出的引用）。
 * - 先查確定的部分（前提確定成立、性質讀到的值都求得出）：那裡的反例是真的，照樣是反例（D464 (2)「算得出」不同的值）。
 * - 沒有反例時，求不出的部分可能發生就是檢查沒有完成，不算證明，也不算前提永遠不成立；`certain` 是確定的部分查完、沒有反例。證明得出前提排除了那些輸入時，照確定的
 *   部分的結果。
 */
async function proveProperty(world: ExpressionWorld, premise: Extract<OutcomePremise, { status: 'complete' }>, property: StoredConclusionProperty, lifecycles: LifecycleDomainResolver, reads: readonly ExpressionReference[] = []): Promise<ConclusionCheck> {
	const claim = await undecidedIn(world, [...referencesOf(property), ...reads], lifecycles)
	const given = premise.predicate === undefined ? [] : [premise.predicate]
	const selection = premise.predicate === undefined ? undefined : await undecidedIn(world, referencesOf({ holds: premise.predicate }), lifecycles)
	const certain = selection === undefined ? given : [await certainly(world, premise.ordered, true, lifecycles)]
	const inside = [...certain, ...(claim === undefined ? [] : [notOf(claim.predicate)])]
	const checked = await checkClaim(world, inside, property, lifecycles, reads)
	if (checked.verdict.status === 'counterexample') return checked
	let cost = checked.cost
	/** 在這些前提和性質的 `assume` 之下有沒有輸入（證明得出沒有時是 true）：問「永遠不成立」的反例。 */
	const empty = async (premises: readonly unknown[]): Promise<boolean> => {
		const found = await checkClaim(world, premises, { ...(property.assume === undefined ? {} : { assume: property.assume }), holds: FALSE }, lifecycles, reads)
		cost += found.cost
		return found.verdict.status === 'vacuous' || found.verdict.status === 'proved'
	}
	let open = premise.open
	const uncertain = [...(selection === undefined ? [] : [notOf(certain[0])]), ...(claim === undefined ? [] : [claim.predicate])]
	if (open === undefined && uncertain.length > 0) {
		// 求不出的輸入會不會發生（求不出的輸出當成自由的值）。
		if (!await empty([...given, anyOf(uncertain)])) open = `${(selection ?? claim)!.why}, and the check covers some of those inputs (D468, D495 (1))`
	}
	if (open === undefined) {
		// 讀到同一份 Lifecycle 好幾個 member 時，前提可能只在走不到的組合上成立（{@link unreachableStates}）：那時前提永遠不成立，不是證明成立。
		const assume = allOf([...inside, ...(property.assume === undefined ? [] : [property.assume])])
		const read = assume === undefined ? [] : [...closureOf(world, [], referencesOf({ holds: assume })).states.values()].map(variable => variable.lifecycleId)
		if (checked.verdict.status !== 'vacuous' && checked.verdict.status !== 'incomplete' && new Set(read).size < read.length && await empty(inside)) return { verdict: { status: 'vacuous' }, cost }
		return { ...checked, cost }
	}
	if (checked.verdict.status === 'incomplete') return { verdict: { status: 'incomplete', reason: `${open}; and for the other inputs, ${checked.verdict.reason}` }, cost }
	return { verdict: { status: 'incomplete', reason: open, certain: true }, cost }
}

/**
 * 證明和抽樣一個性質：前提，加上讀到的決策表輸出照表算（{@link outputFacts}，遞移；由輸出算出的名詞等於那個輸出，{@link computedNouns}）和可達狀態的限制。
 * 有輸出的條件寫不出時輸出是自由的變數：證明成立照樣成立，反例卻可能不是真的，回報成檢查沒有完成（D464 (2)「算得出」不同的值）。`reads` 是性質沒有寫、但讀到的輸出也要照表
 * 算的引用（宣告成 `infeasible` 的組合不會發生）。
 */
async function checkClaim(world: ExpressionWorld, premises: readonly unknown[], property: StoredConclusionProperty, lifecycles: LifecycleDomainResolver, reads: readonly ExpressionReference[] = []): Promise<ConclusionCheck> {
	const given = [...premises, ...(property.assume === undefined ? [] : [property.assume])]
	const constraints: unknown[] = []
	const covered = new Set<string>()
	let loose: string | undefined
	let closure: Closure
	for (;;) {
		const assume = allOf([...given, ...constraints])
		closure = closureOf(world, [], [...referencesOf({ ...property, ...(assume === undefined ? {} : { assume }) }), ...reads])
		if (closure.problems.length > 0) return { verdict: { status: 'incomplete', reason: 'a reference of the premise, the effects or the Predicate does not resolve (validate reports it)' }, cost: 0 }
		const computed = computedNouns(world, closure)
		const nouns = [...computed.outputs].filter(([noun]) => !covered.has(noun))
		const added = [...closure.outputs].filter(id => !covered.has(id)).sort()
		if (nouns.length === 0 && added.length === 0) break
		for (const [noun, output] of nouns) {
			covered.add(noun)
			constraints.push({ op: 'eq', args: [{ noun }, { output }] })
		}
		for (const id of added) {
			covered.add(id)
			const facts = await outputFacts(world, id, lifecycles)
			if (facts.free !== undefined) loose ??= facts.free
			if (facts.constraint !== undefined) constraints.push(facts.constraint)
		}
	}
	const base = [...given, ...constraints, ...reachableRestrictions(world, closure)]
	const joints: unknown[] = []
	let cost = 0
	for (;;) {
		const attempt = checkOnce(world, [...base, ...joints], property)
		cost += attempt.cost
		if (attempt.verdict.status !== 'counterexample' || !attempt.raw) return { verdict: attempt.verdict, cost }
		if (loose !== undefined) return { verdict: { status: 'incomplete', reason: `${loose}, so the counterexample found treats that value as free and may not be real (D468)` }, cost }
		// 每份 Lifecycle 最多加一次可達組合的條件，加了之後反例不會再落在它走不到的組合。
		const unreachable = unreachableStates(world, attempt.closure, attempt.raw)
		if (!unreachable) return { verdict: attempt.verdict, cost }
		if (unreachable.joint === undefined || joints.length >= attempt.closure.states.size) return { verdict: { status: 'incomplete', reason: unreachable.reason }, cost }
		joints.push(unreachable.joint)
	}
}

/** 在一組前提（都要成立）下證明和抽樣一次；`raw` 是反例的輸入（編譯後的名稱）。 */
function checkOnce(world: ExpressionWorld, premises: readonly unknown[], property: StoredConclusionProperty): Readonly<{ verdict: ConclusionVerdict; cost: number; closure: Closure; raw?: Readonly<Record<string, unknown>> }> {
	const assume = allOf(premises)
	const stored: StoredConclusionProperty = { ...(assume === undefined ? {} : { assume }), ...(property.followUp ? { followUp: property.followUp } : {}), holds: property.holds }
	const closure = closureOf(world, [], referencesOf(stored))
	const compiled = compileDefinitions(world, closure, undefined, { properties: { [PROPERTY_NAME]: stored } })
	if (!compiled.result.valid) {
		const diagnostic = compiled.result.diagnostics[0]
		return { closure, verdict: { status: 'incomplete', reason: `the check does not compile (${diagnostic ? `${diagnostic.code}: ${diagnostic.message}` : 'unknown'})` }, cost: 0 }
	}
	const result: ExpressionCheckResult = checkExpression(compiled.result.data, { kind: 'property', property: PROPERTY_NAME }, { limits: activeProofLimits() })
	let cost = 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
	// 前提是不是證明了永遠不成立，另外問一次（和 `expression-sampling.ts` 的性質相同）：bedrock 的「檢查不到任何輸入」不分原因，`holds` 是非線性時也不會回報檢查不到。
	// 有反例、或有樣本檢查到 `holds` 時前提成立過，不必問。
	const reached = result.status === 'counterexample' || (result.status === 'sampled' && result.counts.checked > 0)
	if (!reached && assume !== undefined) {
		const never = compileDefinitions(world, closure, undefined, { predicates: { [ASSUME_NAME]: assume } })
		cost += 1
		if (never.result.valid && proveExpression(never.result.data, { kind: 'never', predicate: ASSUME_NAME }, { limits: activeProofLimits() }).status === 'proved') return { closure, verdict: { status: 'vacuous' }, cost }
	}
	switch (result.status) {
		case 'proved': return { closure, verdict: { status: 'proved' }, cost }
		case 'sampled': return { closure, verdict: { status: 'sampled', counts: result.counts }, cost }
		case 'counterexample': return { closure, raw: result.inputs, verdict: { status: 'counterexample', found: result.found, inputs: inputsBack(world, result.inputs), ...(result.followUp ? { followUp: inputsBack(world, result.followUp) } : {}), minimal: result.minimal }, cost }
		case 'incomplete':
			// 「檢查不到任何輸入」的其他原因（第二組輸入永遠超出範圍、求值永遠失敗）是檢查沒有完成（D360、D361）。
			if (result.reason === 'vacuous') return { closure, verdict: { status: 'incomplete', reason: 'no valid input reaches the claim: the values after the effects are always out of range, or evaluation always fails' }, cost }
			return { closure, verdict: { status: 'incomplete', reason: incompleteReason(result.reason, result.counts) }, cost }
	}
}

function incompleteReason(reason: string, counts: ExpressionSampleCounts | undefined): string {
	const text = reason === 'no-samples' ? 'no sample reached the claim' : reason === 'limit' ? 'some samples exceeded the evaluation limits' : `the claim could not be checked (${reason})`
	return counts ? `${text} (${counts.samples} samples: ${counts.checked} checked, ${counts.unmet} outside the premise, ${counts.discarded} discarded, ${counts.failed} failed, ${counts.limited} over the limits)` : text
}

// ---- 兩個 `effect` 的比對 ----

/** 一個（結果、名詞）的比對：`effects` 是改它的 `effect`（兩個以上）。 */
export type EffectConflictSubject = Readonly<{ operation: string; outcome: string; position: number; noun: string; effects: readonly EffectRef[] }>

/** 一個操作要比對的（結果、名詞）：沒有軟刪除的操作，結果的 `changes` 列的名詞有兩個以上的 `effect`（list 名詞要有兩個都改的欄位）。 */
export function effectConflictSubjects(world: ExpressionWorld, operationId: string): readonly EffectConflictSubject[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const list = Array.isArray(operation.data.outcomes) ? operation.data.outcomes : []
	const subjects: EffectConflictSubject[] = []
	for (const outcome of operation.outcomes) {
		const position = list.findIndex(item => isRecord(item) && item.id === outcome.id)
		const effects = outcomeEffects(world, operationId, outcome.id)
		const nouns = [...new Set(effects.flatMap(item => Object.keys(item.effect.set)))].filter(noun => outcome.changes.includes(noun)).sort()
		for (const noun of nouns) {
			const setting = effects.filter(item => Object.hasOwn(item.effect.set, noun))
			if (setting.length < 2) continue
			subjects.push({ operation: operationId, outcome: outcome.id, position: position < 0 ? 0 : position, noun, effects: setting })
		}
	}
	return subjects
}

const conflictCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<ConclusionCheck>>>>()

/** 一個（結果、名詞）的比對（見檔頭；依世界、Lifecycle 解析器快取）。 */
export function checkEffectConflict(world: ExpressionWorld, subject: EffectConflictSubject, lifecycles: LifecycleDomainResolver): Promise<ConclusionCheck> {
	let byResolver = conflictCache.get(world)
	if (!byResolver) conflictCache.set(world, byResolver = new WeakMap())
	let bySubject = byResolver.get(lifecycles)
	if (!bySubject) byResolver.set(lifecycles, bySubject = new Map())
	const key = `${subject.operation}\u0000${subject.outcome}\u0000${subject.noun}`
	let found = bySubject.get(key)
	if (!found) bySubject.set(key, found = computeEffectConflict(world, subject, lifecycles))
	return found
}

async function computeEffectConflict(world: ExpressionWorld, subject: EffectConflictSubject, lifecycles: LifecycleDomainResolver): Promise<ConclusionCheck> {
	const premise = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	if (premise.status !== 'complete') return { verdict: { status: 'incomplete', reason: premise.reason }, cost: 0 }
	const noun = world.noun(subject.noun)
	if (!noun?.type) return { verdict: { status: 'incomplete', reason: `the noun ${subject.noun} has no type` }, cost: 0 }
	let cost = 0
	let incomplete: string | undefined
	/** 沒有完成的一對都只差求不出的部分（{@link ConclusionVerdict} 的 `certain`）。 */
	let certain = true
	let sampled: ExpressionSampleCounts | undefined
	let vacuous = false
	// 每一對都比：list 名詞只比兩個都改的欄位，相等不會遞移到沒有共同欄位的一對（D495 (2)）。
	for (const [at, left] of subject.effects.entries()) {
		for (const right of subject.effects.slice(at + 1)) {
			const property = pairProperty(noun.type, subject.noun, left, right)
			if (property === undefined) continue
			if ('reason' in property) {
				incomplete ??= property.reason
				certain = false
				continue
			}
			const checked = await proveProperty(world, premise, property, lifecycles)
			cost += checked.cost
			const verdict = checked.verdict
			if (verdict.status === 'counterexample') return { verdict: { ...verdict, pair: [left, right] }, cost }
			if (verdict.status === 'incomplete') {
				if (incomplete === undefined || (certain && !verdict.certain)) incomplete = verdict.reason
				certain &&= verdict.certain === true
			}
			else if (verdict.status === 'sampled') sampled ??= verdict.counts
			else if (verdict.status === 'vacuous') vacuous = true
		}
	}
	if (incomplete !== undefined) return { verdict: { status: 'incomplete', reason: incomplete, ...(certain ? { certain } : {}) }, cost }
	if (vacuous) return { verdict: { status: 'vacuous' }, cost }
	return { verdict: sampled ? { status: 'sampled', counts: sampled } : { status: 'proved' }, cost }
}

/**
 * 兩個 `effect` 對一個名詞的比對寫成的性質：兩個運算式在操作前的值上直接比（不經 `followUp`，算出的值超出名詞範圍也照樣比），純量名詞是兩個值相等（集合是
 * 互為子集合）；list 名詞只比兩個都改的欄位（D495 (2)），`forall` 每一筆兩個 `map` 的欄位值相等。沒有共同的欄位時是 undefined（不比）；有一邊不是 `map`
 * （整個 list 一起設定）時寫不出逐筆的比較，是檢查沒有完成。
 */
function pairProperty(type: StoredNounType, noun: string, first: EffectRef, other: EffectRef): StoredConclusionProperty | Readonly<{ reason: string }> | undefined {
	const left = first.effect.set[noun]
	const right = other.effect.set[noun]
	if (type.type !== 'list') return { holds: sameValueOf(type.type, left, right, { noun }) }
	const leftSet = mapSet(left)
	const rightSet = mapSet(right)
	if (!leftSet || !rightSet) return { reason: 'one of the effects sets the whole list instead of mapping its fields, which the field-by-field comparison does not cover' }
	const shared = type.fields.filter(field => Object.hasOwn(leftSet, field.id) && Object.hasOwn(rightSet, field.id))
	if (shared.length === 0) return undefined
	const parts = shared.map(field => sameValueOf(field.type.type, leftSet[field.id], rightSet[field.id], { field: field.id }))
	return { holds: { op: 'forall', list: noun, holds: parts.length === 1 ? parts[0] : { op: 'all', args: parts } } }
}

/**
 * 兩個運算式的值相同（集合是互為子集合）。enum 和集合的兩邊先放寬成名詞（或欄位）的完整值域再比：bedrock 照 D375 把值沒有交集的比較當成型別錯誤，例如
 * `gold` 和 `basic`，但兩個 `effect` 設成不同的字面值正是要找的矛盾，不是寫錯的比較。`if` 的型別是兩支的聯集，所以寫成「永遠成立時是原本的運算式，否則是名詞」：值不變。
 * 不經 `followUp`：list 的 `map` 兩邊都要讀操作前那一筆的欄位。數值型別照舊直接比，算出的值超出名詞的範圍也比得到。
 */
function sameValueOf(type: string, left: unknown, right: unknown, whole: unknown): unknown {
	if (type !== 'enum' && type !== 'set' && type !== 'ref') return { op: 'eq', args: [left, right] }
	const [a, b] = [left, right].map(value => ({ op: 'if', condition: TRUE, then: value, else: whole }))
	return type === 'set' ? { op: 'all', args: [{ op: 'subset', args: [a, b] }, { op: 'subset', args: [b, a] }] } : { op: 'eq', args: [a, b] }
}

function mapSet(entry: unknown): Readonly<Record<string, unknown>> | undefined {
	return isRecord(entry) && entry.op === 'map' && isRecord(entry.set) ? entry.set : undefined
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
export function checkOperationInvariant(world: ExpressionWorld, subject: InvariantSubject, lifecycles: LifecycleDomainResolver): Promise<ConclusionCheck> {
	let byResolver = invariantCache.get(world)
	if (!byResolver) invariantCache.set(world, byResolver = new WeakMap())
	let bySubject = byResolver.get(lifecycles)
	if (!bySubject) byResolver.set(lifecycles, bySubject = new Map())
	const key = `${subject.rule}\u0000${subject.index}`
	let found = bySubject.get(key)
	if (!found) bySubject.set(key, found = computeInvariant(world, subject, lifecycles))
	return found
}

async function computeInvariant(world: ExpressionWorld, subject: InvariantSubject, lifecycles: LifecycleDomainResolver): Promise<ConclusionCheck> {
	const operation = world.operation(subject.operation)!
	const outcome = operation.outcomes.find(item => item.id === subject.outcome)!
	const read = closureOf(world, [subject.predicate])
	if (read.problems.length > 0) return { verdict: { status: 'incomplete', reason: 'a reference of the Predicate does not resolve (validate reports it)' }, cost: 0 }
	// 讀這個結果觸發或建立的 Lifecycle 的狀態：操作後的狀態不是名詞值的函數，不證（11 §7.4）。
	const touched = new Set([...(outcome.events ?? []).map(event => event.lifecycleId), ...(outcome.creates === undefined ? [] : [outcome.creates])])
	const stateRead = [...read.states.values()].find(variable => touched.has(variable.lifecycleId))
	if (stateRead) return { verdict: { status: 'skipped', reason: 'state', detail: `the Predicate reads the state of the Lifecycle ${stateRead.lifecycleId}, which the outcome ${outcome.key} changes` }, cost: 0 }
	const effects = outcomeEffects(world, subject.operation, subject.outcome)
	const effected = new Set(effects.flatMap(item => Object.keys(item.effect.set)))
	// 讀到 `changes` 列了卻沒有 `effect` 的名詞：「已表達、模型不可驗」（D455 (3)、D464 (1)）。
	const unverifiable = [...read.nouns].filter(noun => !read.typeOnly.has(noun) && outcome.changes.includes(noun) && !effected.has(noun) && definedByOf(world.noun(noun)?.data) === undefined).sort()
	if (unverifiable.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads ${unverifiable.map(noun => world.keyOf(noun) ?? noun).join(', ')}, which the outcome ${outcome.key} lists in its changes and no effect computes` }, cost: 0 }
	// 讀到的決策表輸出（遞移，包括由輸出算出的名詞，D468）讀這個結果改的名詞或 Lifecycle：證明裡輸出是操作前的值，`effect` 之後不會重算，操作後的輸出算不出來，照
	// 「已表達、模型不可驗」不證。
	const computed = computedNouns(world, read)
	if (computed.problem !== undefined) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `${computed.problem}, so its value after the outcome ${outcome.key} cannot be computed` }, cost: 0 }
	const outputs = new Set([...read.outputs, ...computed.outputs.values()])
	if (outputs.size > 0) {
		const reads = outputReads(world, outputs)
		const shown = [...outputs].map(id => outputName(world, id)).sort().join(', ')
		if ('reason' in reads) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads the output ${shown}, and ${reads.reason}, so the output after the outcome ${outcome.key} cannot be computed` }, cost: 0 }
		const lifecycle = [...reads.lifecycles].find(id => touched.has(id))
		if (lifecycle !== undefined) return { verdict: { status: 'skipped', reason: 'state', detail: `the Predicate reads the output ${shown}, whose decision table reads the state of the Lifecycle ${world.keyOf(lifecycle) ?? lifecycle}, which the outcome ${outcome.key} changes` }, cost: 0 }
		const changed = [...reads.nouns].filter(noun => outcome.changes.includes(noun)).sort()
		if (changed.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads the output ${shown}, whose decision table reads ${changed.map(noun => world.keyOf(noun) ?? noun).join(', ')}, which the outcome ${outcome.key} changes; the output is not computed again after the effects` }, cost: 0 }
	}
	// 讀到兩個 `effect` 不一致的名詞（D355 (3)）；比對沒有完成時這個證明也不完整，除非沒有完成的只有求不出的部分
	// （`certain`）：確定的部分兩個 `effect` 一致，invariant 在那裡照樣查（D495 (1)）。
	for (const conflict of effectConflictSubjects(world, subject.operation).filter(item => item.outcome === subject.outcome && read.nouns.has(item.noun) && !read.typeOnly.has(item.noun))) {
		const verdict = (await checkEffectConflict(world, conflict, lifecycles)).verdict
		if (verdict.status === 'counterexample') return { verdict: { status: 'skipped', reason: 'conflict', detail: `two effects of the outcome ${outcome.key} compute different values of ${world.keyOf(conflict.noun) ?? conflict.noun}` }, cost: 0 }
		if (verdict.status === 'incomplete' && !verdict.certain) return { verdict: { status: 'incomplete', reason: `comparing the effects on ${world.keyOf(conflict.noun) ?? conflict.noun} did not finish (${verdict.reason})` }, cost: 0 }
	}
	const premise = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	if (premise.status !== 'complete') return { verdict: { status: 'incomplete', reason: premise.reason }, cost: 0 }
	// 只留 Predicate 讀得到的名詞（經過公式、Predicate、`definedBy`；讀到的決策表讀這個結果改的名詞時上面已經不證）：別的名詞的 `effect` 不影響 invariant，它讀的表有缺口、算出的值超出範圍都不該算進來。
	const readNouns = outcome.changes.filter(noun => read.nouns.has(noun) && !read.typeOnly.has(noun))
	const followUp = mergedEffects(world, effects, readNouns)
	// 沒有 `effect` 時操作後的值就是操作前的值（`changes` 沒列的維持原值，列了卻沒有 `effect` 的上面已經不證）。
	const changed = Object.keys(followUp).length > 0
	return proveProperty(world, premise, {
		assume: { predicate: subject.predicate },
		...(changed ? { followUp } : {}),
		holds: changed ? { predicate: subject.predicate, run: 'followUp' } : { predicate: subject.predicate },
	// 好幾個 `effect` 改同一個名詞時 `followUp` 只取一個：其他的求不出的輸入上，兩個 `effect` 一不一致也不知道。
	}, lifecycles, effects.flatMap(item => Object.entries(item.effect.set).filter(([noun]) => Object.hasOwn(followUp, noun)).flatMap(([noun, value]) => referencesOf({ followUp: { [noun]: value }, holds: TRUE }))))
}

/**
 * 一個結果的全部 `effect` 合成一份 `followUp`：只取 `changes` 列的名詞，由定義算出的名詞不取（`effect` 不能寫它，值照定義算，D468；validate 另外報）；list 名詞的 `map` 以欄位為單位合併，同一個欄位取第一個（D495 (2)）。同一個名詞的
 * `effect` 每一對都比過，有不一致時呼叫端不證，所以取哪一個都一樣。
 */
function mergedEffects(world: ExpressionWorld, effects: readonly EffectRef[], changes: readonly string[]): Readonly<Record<string, unknown>> {
	const followUp: Record<string, unknown> = {}
	for (const { effect } of effects) {
		for (const [noun, value] of Object.entries(effect.set)) {
			if (!changes.includes(noun) || definedByOf(world.noun(noun)?.data) !== undefined) continue
			const existing = followUp[noun]
			if (existing === undefined) {
				followUp[noun] = value
				continue
			}
			const left = mapSet(existing)
			const right = mapSet(value)
			if (world.noun(noun)?.type?.type !== 'list' || !left || !right) continue
			followUp[noun] = { op: 'map', set: { ...right, ...left } }
		}
	}
	return followUp
}

// ---- 診斷 ----

function show(inputs: SampledInputs): string {
	const text = JSON.stringify(inputs)
	return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

const foundBy = (found: 'proof' | 'sample') => found === 'proof' ? 'the proof layer' : 'sampling'

/** 一個操作的兩個 `effect` 比對的診斷（位置是 `/outcomes/<i>`，`target` 是名詞）；`budget` 用完之後的比對列成檢查沒有完成。 */
export async function effectConflictFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver, budget: { remaining: number }): Promise<readonly ConclusionFinding[]> {
	const operation = world.operation(operationId)
	if (!operation) return []
	const findings: ConclusionFinding[] = []
	for (const subject of effectConflictSubjects(world, operationId)) {
		const path = `/outcomes/${subject.position}`
		const outcome = operation.outcomes.find(item => item.id === subject.outcome)!
		const shown = world.keyOf(subject.noun) ?? subject.noun
		if (budget.remaining <= 0) {
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'effect.conflict_check_incomplete', path, target: subject.noun, message: `The sampling budget of this validation was used up, so the effects of the outcome ${outcome.key} on ${shown} were not compared (11 §7.4, D464).`, sampling: { claim: 'effect', budgetExhausted: true } })
			continue
		}
		const checked = await checkEffectConflict(world, subject, lifecycles)
		budget.remaining -= checked.cost
		const verdict = checked.verdict
		if (verdict.status === 'counterexample') {
			const [left, right] = verdict.pair!
			findings.push({
				level: 'advisory',
				kind: 'knownContradiction',
				code: 'effect.conflict',
				path,
				target: subject.noun,
				message: `For inputs that select the outcome ${outcome.key}, the effect at ${left.effect.path} of the Rule ${left.rule} and the effect at ${right.effect.path} of the Rule ${right.rule} compute different values of ${shown}: ${show(verdict.inputs)} (found by ${foundBy(verdict.found)}; 11 §7.4, D464, D495).`,
				sampling: { claim: 'effect', inputs: verdict.inputs, ...(verdict.followUp ? { followUp: verdict.followUp } : {}), minimal: verdict.minimal, found: verdict.found },
			})
		}
		else if (verdict.status === 'incomplete') {
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'effect.conflict_check_incomplete', path, target: subject.noun, message: `The effects of the outcome ${outcome.key} on ${shown} were not compared: ${verdict.reason} (11 §7.4, D464, D495).`, sampling: { claim: 'effect' } })
		}
	}
	return findings
}

/** 一條 Rule 的錨在操作上的 invariant 的診斷（位置是 `/anchors/<i>`，`target` 是 Predicate）；`budget` 用完之後的錨點列成檢查沒有完成。 */
export async function invariantProofFindings(world: ExpressionWorld, ruleId: string, lifecycles: LifecycleDomainResolver, budget: { remaining: number }): Promise<readonly ConclusionFinding[]> {
	const findings: ConclusionFinding[] = []
	for (const index of anchorsOf(world.rule(ruleId)?.data ?? {}).keys()) {
		const subject = invariantSubject(world, ruleId, index)
		if (!subject) continue
		const path = `/anchors/${index}`
		const outcomeKey = world.outcome(subject.outcome)?.outcome.key ?? subject.outcome
		const predicateKey = world.keyOf(subject.predicate) ?? subject.predicate
		const base = { level: 'advisory' as const, path, target: subject.predicate }
		if (budget.remaining <= 0) {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'anchor.invariant_proof_incomplete', message: `The sampling budget of this validation was used up, so the Predicate ${predicateKey} was not checked after the effects of the outcome ${outcomeKey} (11 §7.4, D464).`, sampling: { claim: 'invariant', definition: subject.predicate, budgetExhausted: true } })
			continue
		}
		const checked = await checkOperationInvariant(world, subject, lifecycles)
		budget.remaining -= checked.cost
		const verdict = checked.verdict
		if (verdict.status === 'counterexample') {
			findings.push({
				...base,
				kind: 'knownContradiction',
				code: 'anchor.effect_breaks_invariant',
				message: `For inputs that select the outcome ${outcomeKey} and satisfy the Predicate ${predicateKey} before the operation, the effects of the outcome make it false after: ${show(verdict.inputs)}${verdict.followUp ? ` become ${show(verdict.followUp)}` : ''} (found by ${foundBy(verdict.found)}; 11 §7.4, D361, D464, D495).`,
				sampling: { claim: 'invariant', definition: subject.predicate, inputs: verdict.inputs, ...(verdict.followUp ? { followUp: verdict.followUp } : {}), minimal: verdict.minimal, found: verdict.found },
			})
		}
		else if (verdict.status === 'incomplete') {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'anchor.invariant_proof_incomplete', message: `The Predicate ${predicateKey} was not checked after the effects of the outcome ${outcomeKey}: ${verdict.reason} (11 §7.4, D464, D495).`, sampling: { claim: 'invariant', definition: subject.predicate } })
		}
		else if (verdict.status === 'vacuous') {
			findings.push({ ...base, kind: 'unfinished', code: 'anchor.invariant_vacuous', message: `No valid input both selects the outcome ${outcomeKey} and satisfies the Predicate ${predicateKey} before the operation (proved), so the invariant after the outcome checks nothing (11 §7.4, D360, D464, D495).`, sampling: { claim: 'invariant', definition: subject.predicate } })
		}
	}
	return findings
}
