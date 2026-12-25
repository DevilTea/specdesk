import { claimGate, claimLimitText, withoutResult, type ClaimGate } from './claim-plan'
import type { LifecycleDomainResolver } from './decision-table-check'
import type { ExpressionWorld } from './expression-world'
import { outcomeRepaired } from './operation'
import { operationCompositionFindings, type CompositionFinding } from './operation-composition'
import { checkClaim, inPlace, outcomePremise, premiseSources, premiseWithout, type ClaimPlace, type ConclusionCheck, type OutcomePremise } from './operation-conclusions'
import { operationAnchoredRules } from './operation-under-test'
import { anyOf, FALSE, TRUE } from './stored-conditions'

/**
 * 一個結果有沒有輸入選得到它（11 §7.4〔共識：D531〕）。條件寫「庫存 ≥ 5 而且 ≤ 3」時沒有一次呼叫會成功，成功的結果的 `effect`、invariant 都沒有輸入可以檢查，所以別的檢查找不到錯，也不會說什麼。
 *
 * - **每個結果一個主張**，不看它有沒有 `effect` 或 invariant：問的是同一份前提（`outcomePremise`，合成、換結果、表宣告的不可能的組合都算在內）永遠不成立嗎。前提照 `possible` 加上求不出的部分（`open`），
 *   所以求不出是不是這個結果的輸入可能發生時不報。有輸入時證明層馬上找得到一組，不抽樣也不比對值，所以便宜；和同一個操作的其他主張讀同樣的內容，合成只算一次。
 * - **不問的**：`source: "environment"` 的結果（發不發生由外部系統決定），和沒有任何連到 Predicate 的錨點、決策表或事件的操作（一定選得到）。
 * - **`operation.outcome_never_selected`**（未完成，位置是 `/outcomes/<i>`，`target` 是結果）：訊息寫哪些條件合起來不可能；拿掉之後照樣選不到的不列。合成的檢查（`operation-composition.ts`）已經對這個結果報了
 *   `operation.outcome_not_given`、`operation.outcome_shadowed` 時不重複。
 * - 同一個結果的 invariant 照樣報 `anchor.invariant_vacuous`：它在另一個節點（Rule）上，交接只列 Rule 的那一筆。
 */
export type OutcomeSelectionSubject = Readonly<{ operation: string; outcome: string; position: number }>
/** `verdict`：`vacuous` 是證明了沒有輸入選得到；`proved` 是有輸入（或可能有）；`skipped` 是條件本身有錯，validate 另外報了。`givers`、`conditions`（`vacuous` 才有）：給這個失敗結果的來源，和合起來不可能的其他條件。 */
export type OutcomeSelectionCheck = ConclusionCheck & Readonly<{ givers?: readonly string[]; conditions?: readonly string[] }>

export function outcomeSelectionSubjects(world: ExpressionWorld, operationId: string): readonly OutcomeSelectionSubject[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted || operation.outcomes.some(outcomeRepaired)) return []
	const decided = operation.outcomes.some(outcome => (outcome.events ?? []).length > 0)
		|| operationAnchoredRules(world, operationId).some(({ rule, anchors }) => anchors.some(anchor => (anchor.kind === 'condition' || anchor.kind === 'permission') && (anchor.predicate !== undefined || world.decisionTableOf(rule) !== undefined)))
	if (!decided) return []
	return operation.outcomes.flatMap((outcome, position) => outcome.source === 'environment' ? [] : [{ operation: operationId, outcome: outcome.id, position }])
}

const cache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<OutcomeSelectionCheck>>>>()

export function checkOutcomeSelection(world: ExpressionWorld, subject: OutcomeSelectionSubject, lifecycles: LifecycleDomainResolver, where: ClaimPlace = 'executor'): Promise<OutcomeSelectionCheck> {
	let byResolver = cache.get(world)
	if (!byResolver) cache.set(world, byResolver = new WeakMap())
	let bySubject = byResolver.get(lifecycles)
	if (!bySubject) byResolver.set(lifecycles, bySubject = new Map())
	const { operation, outcome } = subject
	const key = `${operation}\u0000${outcome}`
	let found = bySubject.get(key)
	if (!found) bySubject.set(key, found = inPlace(where, world, { kind: 'outcomeSelection', operation, outcome }, () => computeOutcomeSelection(world, subject, lifecycles), () => bySubject.delete(key)))
	return found
}

async function computeOutcomeSelection(world: ExpressionWorld, { operation, outcome }: OutcomeSelectionSubject, lifecycles: LifecycleDomainResolver): Promise<OutcomeSelectionCheck> {
	let cost = 0
	/** 在這個前提下有沒有輸入：問「永遠不成立」的反例。 */
	const ask = async (premise: OutcomePremise): Promise<ConclusionCheck['verdict']> => {
		if (premise.status !== 'complete') return { status: 'skipped', reason: 'unverifiable', detail: premise.reason }
		const selected = anyOf([premise.possible, ...premise.open.map(part => part.predicate)])
		if (selected === FALSE) return { status: 'vacuous' }
		if (selected === TRUE) return { status: 'proved' }
		const { verdict, cost: spent, unwritten } = await checkClaim(world, selected, { holds: FALSE }, lifecycles)
		cost += spent
		if (unwritten) return { status: 'skipped', reason: 'unverifiable', detail: 'a reference of the conditions does not resolve (validate reports it)' }
		return verdict.status === 'proved' || verdict.status === 'vacuous' ? { status: 'vacuous' } : verdict.status === 'counterexample' ? { status: 'proved' } : verdict
	}
	const verdict = await ask(await outcomePremise(world, operation, outcome, lifecycles))
	if (verdict.status !== 'vacuous') return { verdict, cost }
	// 哪些條件合起來不可能：逐個拿掉，拿掉之後還是沒有輸入的就不是原因。給這個失敗結果的不能拿掉。
	const { givers, others } = await premiseSources(world, operation, outcome, lifecycles)
	const dropped = new Set<number>()
	for (const { index } of others) {
		dropped.add(index)
		if ((await ask(await premiseWithout(world, operation, outcome, lifecycles, dropped))).status !== 'vacuous') dropped.delete(index)
	}
	return { verdict, cost, givers: [...new Set(givers.map(item => item.shown))].sort(), conditions: [...new Set(others.filter(item => !dropped.has(item.index)).map(item => item.shown))].sort() }
}

/** 一個操作選不到的結果的診斷；超過主張數量的上限、或查不出來的列成檢查沒有完成。 */
export async function outcomeSelectionFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver, gate: ClaimGate = claimGate('wait')): Promise<readonly CompositionFinding[]> {
	const findings: CompositionFinding[] = []
	for (const subject of outcomeSelectionSubjects(world, operationId)) {
		const { operation, outcome, position } = subject
		const path = `/outcomes/${position}`
		const base = { level: 'advisory' as const, path, target: outcome }
		const { key, kind, events } = world.outcome(outcome)!.outcome
		const look = gate.look(world, { kind: 'outcomeSelection', operation, outcome }, { node: operationId, path, target: outcome })
		if (withoutResult(look)) continue
		if (look === 'skipped') {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'operation.selection_check_incomplete', message: `${claimLimitText()}, so whether any valid input selects the outcome ${key} was not checked (11 §7.4, D531).` })
			continue
		}
		const { verdict, givers = [], conditions = [] } = await checkOutcomeSelection(world, subject, lifecycles)
		if (verdict.status === 'incomplete') findings.push({ ...base, kind: 'checkIncomplete', code: 'operation.selection_check_incomplete', message: `Whether any valid input selects the outcome ${key} was not settled: ${verdict.reason} (11 §7.4, D531).` })
		if (verdict.status !== 'vacuous') continue
		const reported = await operationCompositionFindings(world, operationId, lifecycles)
		if (reported.some(item => item.target === outcome && ALREADY.has(item.code))) continue
		const replaced = world.operation(operationId)!.outcomes.some(item => (item.events ?? []).some(event => event.whenUnavailable === outcome))
		findings.push({ ...base, kind: 'unfinished', code: 'operation.outcome_never_selected', message: `No valid input selects the outcome ${key} (proved)${neverText({ failure: kind === 'failure', several: world.operation(operationId)!.outcomes.filter(item => item.kind === 'success').length > 1, givers, conditions, events: (events ?? []).length > 0, replaces: replaced })} (11 §7.4, D531).` })
	}
	return findings
}

/** 為什麼選不到、怎麼改。`several`：操作有好幾個成功的結果，由決策表決定是哪一個，所以選不到不一定是條件沒有通過。 */
function neverText({ failure, several, givers, conditions, events, replaces }: Readonly<{ failure: boolean; several: boolean; givers: readonly string[]; conditions: readonly string[]; events: boolean; replaces: boolean }>): string {
	const together = conditions.length > 1 ? `all of ${conditions.join(', ')} at the same time` : conditions[0]
	const state = events || replaces ? ` in a state the Lifecycle reaches where ${[...(events ? ['its events are available'] : []), ...(replaces ? ['it replaces an outcome whose event is unavailable'] : [])].join(', or ')}` : ''
	if (failure && givers.length > 0) return `: ${givers.length > 1 ? `none of ${givers.join(', ')} gives` : `${givers[0]} never gives`} it${together === undefined ? '' : ` when the input also passes ${together}, which would give an earlier failure`}${state}. Change what gives it, or remove the outcome`
	if (together !== undefined && !failure && several) return `: with ${conditions.join(' and ')}, no valid input leads to it${state}, so its effects and invariants are checked for no input. Change ${conditions.length > 1 ? 'one of them' : 'it'}, or remove the outcome`
	if (together !== undefined) return `: no valid input passes ${together}${state}, so its effects and invariants are checked for no input. Change ${conditions.length > 1 ? 'one of them' : 'it'}, or remove the outcome`
	if (state !== '') return `: there is no input${state}. Check the events and the states of the Lifecycle, or remove the outcome`
	return ': the decision tables of the operation declare every combination infeasible. Correct their infeasible combinations, or remove the outcome'
}

/** 合成的檢查已經說了這個結果永遠不會回。 */
const ALREADY: ReadonlySet<string> = new Set(['operation.outcome_not_given', 'operation.outcome_shadowed'])
