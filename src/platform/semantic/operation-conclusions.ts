import { checkExpression, proveExpression, type ExpressionCheckResult, type ExpressionSampleCounts } from 'bedrock/expression'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic } from '../../domain/validation'
import { anchorsOf, isOperationAnchor } from './anchors'
import { activeProofLimits } from './check-limits'
import type { StoredCell, StoredCondition, StoredInterval, ValueType } from './decision-table'
import type { LifecycleDomainResolver } from './decision-table-check'
import type { StoredRegion } from './decision-table-compile'
import { definedByOf } from './defined-by'
import { closureOf, compileDefinitions, inputsBack, type Closure } from './expression-compile'
import { walkProperty, type ExpressionReference, type RuleEffect } from './expression-format'
import type { SampledInputs, SamplingDetail } from './expression-sampling'
import type { ExpressionWorld } from './expression-world'
import type { StoredListType, StoredNounType } from './noun-type'
import type { StoredOutcome } from './operation'
import { operationOutcomeRegions, type OutcomeRegions } from './operation-composition'
import { lifecycleReach, type LifecycleReach } from './operation-lifecycle'
import { operationAnchoredRules } from './operation-under-test'

/**
 * 結論衝突的比對（建模擴充第 7 步；11 §7.4「建模擴充的新檢查」〔共識：D464 (2)、D495〕，D361）：模型上（不只是例子列）的兩種已知矛盾。
 *
 * - **兩個 `effect` 不一致**（`effect.conflict`）：同一個操作、同一個結果，有好幾條 Rule 的 `effect` 改同一個名詞。前提是合成選到這個結果的區域（D495 (1)），在區域裡
 *   找得到讓兩個運算式值不同的輸入就是已知矛盾。純量名詞照 D361 的性質證明：第一個 `effect` 當 `followUp`，`holds` 是「操作後的值等於另一個 `effect` 在操作前的值上
 *   算出的值」；list 名詞以欄位為單位（D495 (2)），只比兩個都用 `map` 改的欄位：`forall` 每一筆，兩個 `map` 算出的欄位值相同。好幾個 `effect` 時每一個都和第一個比
 *   （都相同就全部相同）。每個（結果、名詞）一筆，位置是操作的 `/outcomes/<i>`，`target` 是名詞。
 * - **`effect` 違反同一個結果的 invariant**（`anchor.effect_breaks_invariant`）：錨在操作上的 invariant 錨點，前提是合成選到這個結果的區域，再加上操作前的值滿足
 *   invariant；`followUp` 是這個結果的全部 `effect`（`changes` 列的名詞，好幾個 `effect` 改同一個 list 時照欄位合併），`holds` 是 invariant 的 Predicate 讀操作後的值
 *   （D361 的 `run: "followUp"`，D464 (2)）。位置是 invariant Rule 的 `/anchors/<i>`。
 *
 * **前提**（{@link outcomePremise}，D495 (1)）：合成後的 `first` 表上選到這個結果的區域（`operationOutcomeRegions`）轉成 Predicate：Predicate 欄換成那個 Predicate
 * （比 18 §2.1 各自獨立取值的假設更精確）；名詞、公式、決策表輸出的欄換成比較；別的 Lifecycle 的狀態欄換成 `{ state, in }`；只有文字的錨點投影掉（任何值都可能）。
 * `source: "environment"` 的結果不受限；`whenUnavailable` 換成的結果併上「事件在某個可達的快照不可用、會換成它的結果」的區域（遞移）。合成求不出、Lifecycle 讀不到或
 * 超過檢查預算時是檢查沒有完成。證明裡讀到的 Lifecycle 狀態變數只取可達的狀態（D355：只看列經過的快照）；可達快照列不出來時照全部狀態（已知限制，11 §7.4）。
 *
 * **結果**（〔推得：D312、D347、D360、D361、D368、D472、D483 (3)、D491 (1)〕）：證明成立不報診斷（invariant 的證據層級升到證明）；證明層找到的反例是已知矛盾，抽樣找到的
 * 一樣是已知矛盾，只擋 G2（`sampling.found`）；抽樣沒有反例時 invariant 的層級是抽樣通過；沒有完成是檢查沒有完成（D 級）；前提證明了永遠不成立時，invariant 是未完成
 * （`anchor.invariant_vacuous`，比照 `property.vacuous`），兩個 `effect` 的比對不報（這個結果永遠不會被選到，合成的檢查另外報）。
 *
 * **不證的情況**（層級維持例子一致，不另外報）：invariant 讀到這個結果 `changes` 列了、卻沒有 `effect` 的名詞（「已表達、模型不可驗」）；讀到這個結果觸發或建立的
 * Lifecycle 的狀態（操作後的狀態不是名詞值的函數）；讀到兩個 `effect` 已知不一致的名詞（矛盾另外報，D355 (3)）。
 *
 * 結果依世界、Lifecycle 解析器快取，預算由呼叫端照 `cost` 扣（和 `expression-sampling.ts` 相同）。
 */

export type ConclusionFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind; target?: string; sampling: SamplingDetail }>

/** 一次檢查的結果。 */
export type ConclusionVerdict =
	| Readonly<{ status: 'proved' }>
	| Readonly<{ status: 'sampled'; counts: ExpressionSampleCounts }>
	| Readonly<{ status: 'counterexample'; found: 'proof' | 'sample'; inputs: SampledInputs; followUp?: SampledInputs; minimal: boolean; pair?: readonly [EffectRef, EffectRef] }>
	| Readonly<{ status: 'incomplete'; reason: string }>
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

/** 合成選到一個結果的區域寫成的 Predicate（存放的格式）：`predicate` 沒有時是不受限。 */
export type OutcomePremise = Readonly<{ status: 'complete'; predicate?: unknown }> | Readonly<{ status: 'incomplete'; reason: string }>

const premiseCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<OutcomePremise>>>>()

/** 合成選到這個結果的區域（見檔頭「前提」）。 */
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
	if (composed.status !== 'complete') return { status: 'incomplete', reason: composed.reason }
	const selected = replacedInto(world, operation.outcomes, outcomeId)
	if ('reason' in selected) return { status: 'incomplete', reason: selected.reason }
	const boxes: unknown[] = []
	for (const outcome of selected.outcomes) {
		for (const box of composed.regions.get(outcome) ?? []) {
			const predicate = boxPredicate(composed, box)
			if (predicate === undefined) return { status: 'complete' }
			boxes.push(predicate)
		}
	}
	if (boxes.length === 0) return { status: 'complete', predicate: FALSE }
	return { status: 'complete', predicate: boxes.length === 1 ? boxes[0] : { op: 'any', args: boxes } }
}

/**
 * 會變成這個結果的結果：它自己，加上事件在某個可達的快照不可用、`whenUnavailable` 指到它的結果（遞移，D463 (3)、D493 (2)、D494）。同一個結果好幾個事件同時不可用時
 * 照 `outcomes` 順序取最前面的；這裡只看「可能換成它」，好幾個同時不可用時一律算進來（只會放寬）。Lifecycle 讀不到或超過檢查預算時求不出。
 */
function replacedInto(world: ExpressionWorld, outcomes: readonly StoredOutcome[], target: string): Readonly<{ outcomes: readonly string[] }> | Readonly<{ reason: string }> {
	const found = new Set([target])
	const queue = [target]
	while (queue.length > 0) {
		const into = queue.shift()!
		for (const outcome of outcomes) {
			if (found.has(outcome.id)) continue
			const events = outcome.events ?? []
			if (!events.some(event => event.whenUnavailable === into)) continue
			const blocked = blockableEvents(world, outcome)
			if ('reason' in blocked) return blocked
			if (events.some((event, position) => event.whenUnavailable === into && blocked.positions.has(position))) {
				found.add(outcome.id)
				queue.push(outcome.id)
			}
		}
	}
	return { outcomes: [...found] }
}

/** 一個結果的事件裡，在某個可達的快照會是第一個不可用的（同一份 Lifecycle 照順序走，D494；`creates` 的 Lifecycle 從初始狀態，D493 (3)）。 */
function blockableEvents(world: ExpressionWorld, outcome: StoredOutcome): Readonly<{ positions: ReadonlySet<number> }> | Readonly<{ reason: string }> {
	const positions = new Set<number>()
	const groups = new Map<string, { position: number; event: string }[]>()
	for (const [position, event] of (outcome.events ?? []).entries()) groups.set(event.lifecycleId, [...groups.get(event.lifecycleId) ?? [], { position, event: event.event }])
	for (const [lifecycleId, events] of groups) {
		const model = world.lifecycle(lifecycleId)?.model
		if (!model || world.lifecycle(lifecycleId)?.deleted) return { reason: `the Lifecycle ${lifecycleId} that the outcome ${outcome.key} triggers does not resolve or is deleted, so whether the outcome is replaced is unknown` }
		const reach = lifecycleReach(model)
		if (reach.status !== 'complete') return { reason: `the reachable states of the Lifecycle ${lifecycleId} ${reach.status === 'incomplete' ? 'go over the check budget' : 'cannot be listed (the model does not compile)'}` }
		for (const start of outcome.creates === lifecycleId ? [0] : reach.rows.map((_, at) => at)) {
			let at = start
			for (const item of events) {
				const next = reach.rows[at]!.next.get(item.event)
				if (next === undefined) {
					positions.add(item.position)
					break
				}
				at = next
			}
		}
	}
	return { positions }
}

type Columns = Extract<OutcomeRegions, { status: 'complete' }>['columns']

/** 區域的一個方塊寫成 Predicate；不受任何欄限制時是 undefined。 */
function boxPredicate(composed: Extract<OutcomeRegions, { status: 'complete' }>, box: StoredRegion[number]): unknown {
	const parts: unknown[] = []
	for (const [name, cell] of Object.entries(box)) {
		const part = cellPredicate(composed.columns, name, cell)
		if (part !== undefined) parts.push(part)
	}
	if (parts.length === 0) return undefined
	return parts.length === 1 ? parts[0] : { op: 'all', args: parts }
}

/** 一格寫成 Predicate；只有文字的錨點的欄（任何值都可能）和認不得的欄是 undefined。 */
function cellPredicate(columns: Columns, name: string, cell: StoredCell): unknown {
	const column = columns.get(name)
	if (!column) return undefined
	const source = column.source
	const conditions: readonly StoredCondition[] = Array.isArray(cell) ? cell : [cell as StoredCondition]
	if (source.kind === 'text' || source.kind === 'operation') return undefined
	if (source.kind === 'lifecycle') {
		const states = conditions.filter((item): item is string => typeof item === 'string')
		return { state: { lifecycleId: source.target, ...(source.member ? { member: source.member } : {}) }, in: states }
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

/** 證明和抽樣一個性質（存放的格式）：前提加上可達狀態的限制。 */
function proveProperty(world: ExpressionWorld, premise: unknown, property: StoredConclusionProperty): ConclusionCheck {
	const assumeOf = (restrictions: readonly unknown[]) => {
		const parts = [...(premise === undefined ? [] : [premise]), ...(property.assume === undefined ? [] : [property.assume]), ...restrictions]
		return parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { op: 'all', args: parts }
	}
	const first: StoredConclusionProperty = { ...property, ...(assumeOf([]) === undefined ? {} : { assume: assumeOf([]) }) }
	const firstClosure = closureOf(world, [], referencesOf(first))
	if (firstClosure.problems.length > 0) return { verdict: { status: 'incomplete', reason: 'a reference of the premise, the effects or the Predicate does not resolve (validate reports it)' }, cost: 0 }
	const restrictions = reachableRestrictions(world, firstClosure)
	const assume = assumeOf(restrictions)
	const stored: StoredConclusionProperty = { ...(assume === undefined ? {} : { assume }), ...(property.followUp ? { followUp: property.followUp } : {}), holds: property.holds }
	const closure = restrictions.length === 0 ? firstClosure : closureOf(world, [], referencesOf(stored))
	const compiled = compileDefinitions(world, closure, undefined, { properties: { [PROPERTY_NAME]: stored } })
	if (!compiled.result.valid) {
		const diagnostic = compiled.result.diagnostics[0]
		return { verdict: { status: 'incomplete', reason: `the check does not compile (${diagnostic ? `${diagnostic.code}: ${diagnostic.message}` : 'unknown'})` }, cost: 0 }
	}
	const result: ExpressionCheckResult = checkExpression(compiled.result.data, { kind: 'property', property: PROPERTY_NAME }, { limits: activeProofLimits() })
	let cost = 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
	// 前提是不是證明了永遠不成立，另外問一次（和 `expression-sampling.ts` 的性質相同）：bedrock 的「檢查不到任何輸入」不分原因，`holds` 是非線性時也不會回報檢查不到。
	// 有反例、或有樣本檢查到 `holds` 時前提成立過，不必問。
	const reached = result.status === 'counterexample' || (result.status === 'sampled' && result.counts.checked > 0)
	if (!reached && assume !== undefined) {
		const never = compileDefinitions(world, closure, undefined, { predicates: { [ASSUME_NAME]: assume } })
		cost += 1
		if (never.result.valid && proveExpression(never.result.data, { kind: 'never', predicate: ASSUME_NAME }, { limits: activeProofLimits() }).status === 'proved') return { verdict: { status: 'vacuous' }, cost }
	}
	switch (result.status) {
		case 'proved': return { verdict: { status: 'proved' }, cost }
		case 'sampled': return { verdict: { status: 'sampled', counts: result.counts }, cost }
		case 'counterexample': return { verdict: { status: 'counterexample', found: result.found, inputs: inputsBack(world, result.inputs), ...(result.followUp ? { followUp: inputsBack(world, result.followUp) } : {}), minimal: result.minimal }, cost }
		case 'incomplete':
			// 「檢查不到任何輸入」的其他原因（第二組輸入永遠超出範圍、求值永遠失敗）是檢查沒有完成（D360、D361）。
			if (result.reason === 'vacuous') return { verdict: { status: 'incomplete', reason: 'no valid input reaches the claim: the values after the effects are always out of range, or evaluation always fails' }, cost }
			return { verdict: { status: 'incomplete', reason: incompleteReason(result.reason, result.counts) }, cost }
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
	const [first, ...others] = subject.effects
	let cost = 0
	let incomplete: string | undefined
	let sampled: ExpressionSampleCounts | undefined
	let vacuous = false
	for (const other of others) {
		const property = pairProperty(noun.type, subject.noun, first!, other)
		if (property === undefined) continue
		if ('reason' in property) {
			incomplete ??= property.reason
			continue
		}
		const checked = proveProperty(world, premise.predicate, property)
		cost += checked.cost
		const verdict = checked.verdict
		if (verdict.status === 'counterexample') return { verdict: { ...verdict, pair: [first!, other] }, cost }
		if (verdict.status === 'incomplete') incomplete ??= verdict.reason
		else if (verdict.status === 'sampled') sampled ??= verdict.counts
		else if (verdict.status === 'vacuous') vacuous = true
	}
	if (incomplete !== undefined) return { verdict: { status: 'incomplete', reason: incomplete }, cost }
	if (vacuous) return { verdict: { status: 'vacuous' }, cost }
	return { verdict: sampled ? { status: 'sampled', counts: sampled } : { status: 'proved' }, cost }
}

/**
 * 兩個 `effect` 對一個名詞的比對寫成的性質：純量名詞用第一個當 `followUp`、`holds` 是兩個值相等（集合是互為子集合）；list 名詞只比兩個都改的欄位（D495 (2)），
 * `forall` 每一筆兩個 `map` 的欄位值相等。沒有共同的欄位時是 undefined（不比）；有一邊不是 `map`（整個 list 一起設定）時寫不出逐筆的比較，是檢查沒有完成。
 */
function pairProperty(type: StoredNounType, noun: string, first: EffectRef, other: EffectRef): StoredConclusionProperty | Readonly<{ reason: string }> | undefined {
	const left = first.effect.set[noun]
	const right = other.effect.set[noun]
	if (type.type !== 'list') {
		const equal = type.type === 'set'
			? { op: 'all', args: [{ op: 'subset', args: [{ noun, run: 'followUp' }, right] }, { op: 'subset', args: [right, { noun, run: 'followUp' }] }] }
			: { op: 'eq', args: [{ noun, run: 'followUp' }, right] }
		return { followUp: { [noun]: left }, holds: equal }
	}
	const leftSet = mapSet(left)
	const rightSet = mapSet(right)
	if (!leftSet || !rightSet) return { reason: 'one of the effects sets the whole list instead of mapping its fields, which the field-by-field comparison does not cover' }
	const shared = type.fields.filter(field => Object.hasOwn(leftSet, field.id) && Object.hasOwn(rightSet, field.id))
	if (shared.length === 0) return undefined
	const compare = (field: StoredListType['fields'][number]) => field.type.type === 'set'
		? { op: 'all', args: [{ op: 'subset', args: [leftSet[field.id], rightSet[field.id]] }, { op: 'subset', args: [rightSet[field.id], leftSet[field.id]] }] }
		: { op: 'eq', args: [leftSet[field.id], rightSet[field.id]] }
	const parts = shared.map(compare)
	return { holds: { op: 'forall', list: noun, holds: parts.length === 1 ? parts[0] : { op: 'all', args: parts } } }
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
	const unverifiable = [...read.nouns].filter(noun => outcome.changes.includes(noun) && !effected.has(noun) && definedByOf(world.noun(noun)?.data) === undefined).sort()
	if (unverifiable.length > 0) return { verdict: { status: 'skipped', reason: 'unverifiable', detail: `the Predicate reads ${unverifiable.map(noun => world.keyOf(noun) ?? noun).join(', ')}, which the outcome ${outcome.key} lists in its changes and no effect computes` }, cost: 0 }
	// 讀到兩個 `effect` 不一致的名詞（D355 (3)）；比對沒有完成時這個證明也不完整。
	for (const conflict of effectConflictSubjects(world, subject.operation).filter(item => item.outcome === subject.outcome && read.nouns.has(item.noun))) {
		const verdict = (await checkEffectConflict(world, conflict, lifecycles)).verdict
		if (verdict.status === 'counterexample') return { verdict: { status: 'skipped', reason: 'conflict', detail: `two effects of the outcome ${outcome.key} compute different values of ${world.keyOf(conflict.noun) ?? conflict.noun}` }, cost: 0 }
		if (verdict.status === 'incomplete') return { verdict: { status: 'incomplete', reason: `comparing the effects on ${world.keyOf(conflict.noun) ?? conflict.noun} did not finish (${verdict.reason})` }, cost: 0 }
	}
	const premise = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	if (premise.status !== 'complete') return { verdict: { status: 'incomplete', reason: premise.reason }, cost: 0 }
	const followUp = mergedEffects(world, effects, outcome.changes)
	return proveProperty(world, premise.predicate, {
		assume: { predicate: subject.predicate },
		...(Object.keys(followUp).length > 0 ? { followUp } : {}),
		holds: { predicate: subject.predicate, run: 'followUp' },
	})
}

/** 一個結果的全部 `effect` 合成一份 `followUp`：只取 `changes` 列的名詞；list 名詞的 `map` 以欄位為單位合併，同一個欄位取第一個（D495 (2)）。 */
function mergedEffects(world: ExpressionWorld, effects: readonly EffectRef[], changes: readonly string[]): Readonly<Record<string, unknown>> {
	const followUp: Record<string, unknown> = {}
	for (const { effect } of effects) {
		for (const [noun, value] of Object.entries(effect.set)) {
			if (!changes.includes(noun)) continue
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
