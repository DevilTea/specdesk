import { claimGate, claimLimitText, withoutResult, type ClaimGate } from './claim-plan'
import type { LifecycleDomainResolver } from './decision-table-check'
import type { ExpressionWorld } from './expression-world'
import { outcomeRepaired } from './operation'
import { operationCompositionFindings, operationOutcomeSources, type CompositionFinding } from './operation-composition'
import { checkClaim, inPlace, selectionParts, type ClaimPlace, type PremiseScope, type SelectionParts } from './operation-conclusions'
import { leadsTo } from './operation-lifecycle'
import { operationAnchoredRules } from './operation-under-test'
import { anyOf, FALSE, TRUE } from './stored-conditions'

/**
 * 一個操作的每個結果有沒有輸入選得到它（11 §7.4〔共識：D531〕）。條件寫「庫存 ≥ 5 而且 ≤ 3」時沒有一次呼叫會成功，成功的結果的 `effect`、invariant 都沒有輸入可以檢查，所以別的檢查找不到錯，也不會說什麼。
 *
 * - **一個操作一個主張**，不看結果有沒有 `effect` 或 invariant：問的是同一份前提（`selectionParts`，合成、換結果、表宣告的不可能的組合都算在內）永遠不成立嗎。前提照 `possible` 加上求不出的部分（`open`），
 *   所以求不出是不是這個結果的輸入可能發生時不報。一個主張裡依 `outcomes` 的順序問，前面找到的原因先拿來試後面的結果；分開算的話，用前面的原因會讓結果看計算的先後。
 * - **不問的**：`source: "environment"` 的結果（發不發生由外部系統決定），和沒有任何連到 Predicate 的錨點、決策表或事件的操作（一定選得到）。
 * - **原因**（{@link NeverCause}）：先找單獨就沒有輸入的條件，全部列出來（只改好一個，另一個照樣擋住）；沒有的話找一組最小的，拿掉其中任何一個就不能證明了。表宣告不可能的組合和表的列分開算。
 * - **`operation.outcome_never_selected`**（未完成）：原因相同的結果合成一筆，位置是第一個結果 `/outcomes/<i>`（`target` 也是它），訊息列出全部的結果。合成的檢查（`operation-composition.ts`）已經對
 *   一個結果報了 `operation.outcome_not_given`、`operation.outcome_shadowed` 時，那個結果不列。
 * - **`operation.selection_check_incomplete`**（檢查沒有完成）：證不出來也找不到輸入，或超過主張數量的上限。條件本身有錯（引用、型別）時不報，那裡已經報了。
 *   檢查時真的算出這個結果的例子列（`RowsSelecting`）證明了它選得到，那個結果不列。只在寫診斷時看列：主張的結果不看，改例子不會重算主張；證明了選不到的照樣報，列不能推翻證明。
 * - 同一個結果的 invariant 照樣報 `anchor.invariant_vacuous`：它在另一個節點（Rule）上，交接只列 Rule 的那一筆。
 */
export type OutcomeSelectionSubject = Readonly<{ operation: string }>
/**
 * 一個結果為什麼選不到：`given` 是原因和給不給它有關，`givers` 是給它、或給它換掉的結果的來源（`replaces`：有換掉的結果），`conditions` 是要先通過的條件和表，`infeasible` 是宣告了不可能的組合的表，`routed` 是還要看事件可不可用。
 * `alone` 是列出的每一個單獨就沒有輸入（沒有 `alone` 時是合起來）。
 */
export type NeverCause = Readonly<{ given: boolean; replaces: boolean; givers: readonly string[]; conditions: readonly string[]; infeasible: readonly string[]; routed: boolean; alone: boolean }>
/** `skipped`：前提讀不出來或寫不成定義，validate 另外報了。 */
export type OutcomeSelection = Readonly<{ outcome: string }> & (Readonly<{ status: 'selectable' | 'skipped' }> | Readonly<{ status: 'unsettled'; reason: string }> | Readonly<{ status: 'never'; cause: NeverCause }>)
export type OutcomeSelectionCheck = Readonly<{ outcomes: readonly OutcomeSelection[]; cost: number }>

export function outcomeSelectionSubject(world: ExpressionWorld, operationId: string): OutcomeSelectionSubject | undefined {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted || operation.outcomes.some(outcomeRepaired) || operation.outcomes.every(outcome => outcome.source === 'environment')) return undefined
	const decided = operation.outcomes.some(outcome => (outcome.events ?? []).length > 0)
		|| operationAnchoredRules(world, operationId).some(({ rule, anchors }) => anchors.some(anchor => (anchor.kind === 'condition' || anchor.kind === 'permission') && (anchor.predicate !== undefined || world.decisionTableOf(rule) !== undefined)))
	return decided ? { operation: operationId } : undefined
}

const cache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<OutcomeSelectionCheck>>>>()

export function checkOutcomeSelection(world: ExpressionWorld, { operation }: OutcomeSelectionSubject, lifecycles: LifecycleDomainResolver, where: ClaimPlace = 'executor'): Promise<OutcomeSelectionCheck> {
	let byResolver = cache.get(world)
	if (!byResolver) cache.set(world, byResolver = new WeakMap())
	let byOperation = byResolver.get(lifecycles)
	if (!byOperation) byResolver.set(lifecycles, byOperation = new Map())
	let found = byOperation.get(operation)
	if (!found) byOperation.set(operation, found = inPlace(where, world, { kind: 'outcomeSelection', operation }, () => computeOutcomeSelection(world, operation, lifecycles), () => byOperation.delete(operation)))
	return found
}

/** 前面的結果找到的原因：留下的部分（不含給它的來源）和怎麼看前提。 */
type Known = Readonly<{ kept: readonly number[] } & Omit<PremiseScope, 'keep'>>
/** 後面的結果最多先試幾個前面找到的原因（從最近的開始）：選得到的結果每一個都白試一次。 */
const MAX_TRIED_CAUSES = 2
/** 整個前提查不完時，部分不超過這麼多才一個一個拿掉再問：每一次都可能用完預算。 */
const MAX_LEFT_OUT = 16
type Answer = Readonly<{ status: 'never' | 'selectable' | 'skipped' }> | Readonly<{ status: 'unsettled'; reason: string }>

async function computeOutcomeSelection(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<OutcomeSelectionCheck> {
	const asked = world.operation(operationId)!.outcomes.filter(outcome => outcome.source !== 'environment').map(outcome => outcome.id)
	const found = await selectionParts(world, operationId, lifecycles)
	if ('status' in found) return { outcomes: asked.map(outcome => ({ outcome, status: 'skipped' })), cost: 0 }
	let cost = 0
	const answers = new Map<string, Answer>()
	/** 這個前提下有沒有輸入：問「永遠不成立」的反例。好幾個結果的同一部分是同一個前提，只問一次。 */
	const ask = async (outcome: string, scope?: PremiseScope): Promise<Answer> => {
		const premise = found.premise(outcome, scope)
		const selected = anyOf([premise.possible, ...premise.open.map(part => part.predicate)])
		if (selected === FALSE) return { status: 'never' }
		if (selected === TRUE) return { status: 'selectable' }
		const key = JSON.stringify(selected)
		let answer = answers.get(key)
		if (!answer) {
			const { verdict, cost: spent, unwritten } = await checkClaim(world, selected, { holds: FALSE }, lifecycles)
			cost += spent
			answer = unwritten ? { status: 'skipped' } : verdict.status === 'proved' || verdict.status === 'vacuous' ? { status: 'never' } : verdict.status === 'incomplete' ? { status: 'unsettled', reason: verdict.reason } : { status: 'selectable' }
			answers.set(key, answer)
		}
		return answer
	}
	const search = causeSearch(found, async (outcome, scope) => (await ask(outcome, scope)).status === 'never')
	const outcomes: OutcomeSelection[] = []
	for (const outcome of asked) {
		// 已經知道的原因先試：成立的話不必再證整個前提。
		let known = await search.known(outcome)
		let answer = known ? undefined : await ask(outcome)
		// 整個前提查不完時（例如有一個條件是兩個名詞相乘），其他的條件可能已經足以證明。
		if (answer?.status === 'unsettled' && (known = await search.settled(outcome))) answer = undefined
		if (answer && answer.status !== 'never') outcomes.push(answer.status === 'unsettled' ? { outcome, ...answer } : { outcome, status: answer.status })
		else outcomes.push({ outcome, status: 'never', cause: await search.cause(outcome, known) })
	}
	return { outcomes, cost }
}

type Empty = (outcome: string, scope: PremiseScope) => Promise<boolean>

/**
 * 找一個操作的結果為什麼選不到。`known` 是前面的結果的原因裡對這個結果也成立的；`settled` 給整個前提查不完的結果用：看少一點的部分，已經沒有輸入時就是原因（部分越少，輸入只會越多）。先看單獨一個，再看拿掉一個之後的其他全部；有兩個以上查不完的部分時找不到。
 */
function causeSearch({ parts, givers, routed, replaces }: SelectionParts, empty: Empty): Readonly<{ known: (outcome: string) => Promise<Known | undefined>; settled: (outcome: string) => Promise<Known | undefined>; cause: (outcome: string, known: Known | undefined) => Promise<NeverCause> }> {
	// 給前面的結果的排前面：好幾組都能說明時挑它們，後面的結果才會是同樣的原因，合成一筆。
	const all = parts.map((_, index) => index).sort((left, right) => parts[left]!.rank - parts[right]!.rank)
	let single: readonly number[] = []
	const causes: Known[] = []
	const scopeOf = (outcome: string, { kept, given, route }: Known): PremiseScope => ({ keep: new Set(given ? [...kept, ...givers(outcome)] : kept), given, route })
	const alone = (index: number): Known => ({ kept: [index], given: false, route: false })
	const emptyFor = (outcome: string, known: Known) => empty(outcome, scopeOf(outcome, known))
	/** 看前提的方式，先看和給不給它、和事件都無關的。 */
	const ways = (outcome: string, kept: readonly number[]): readonly [...Known[], Known] => {
		const route = routed(outcome)
		return [{ kept, given: false, route: false }, ...(route ? [{ kept, given: false, route }, { kept, given: true, route: false }] : []), { kept, given: true, route }]
	}
	const first = async (outcome: string, tried: Iterable<Known>) => {
		for (const known of tried) if (await emptyFor(outcome, known)) return known
		return undefined
	}
	/** `kept` 裡最小的一組（QuickXplain）：`kept` 全部留下時沒有輸入。一次拿掉一半，條件多時不必逐個試；好幾組都行時留排在前面的。 */
	const smallest = async (outcome: string, { kept, ...how }: Known): Promise<readonly number[]> => {
		const isEmpty = (indexes: readonly number[]) => emptyFor(outcome, { kept: indexes, ...how })
		const within = async (base: readonly number[], changed: boolean, candidates: readonly number[]): Promise<readonly number[]> => {
			if (candidates.length === 0 || (changed && await isEmpty(base))) return []
			if (candidates.length === 1) return candidates
			const half = candidates.length >> 1
			const [left, right] = [candidates.slice(0, half), candidates.slice(half)]
			const fromRight = await within([...base, ...left], true, right)
			return [...await within([...base, ...fromRight], fromRight.length > 0, left), ...fromRight]
		}
		// 一開始就看一個都不留的：給它的來源一定留著（`scopeOf`），只有它們就沒有輸入時一個條件都不列。
		return within([], true, kept)
	}
	const named = (outcome: string, kept: readonly number[], how: Omit<Known, 'kept'>, separate: boolean): NeverCause => {
		const shown = (indexes: readonly number[], infeasible: boolean) => [...new Set(indexes.filter(index => parts[index]!.infeasible === infeasible).map(index => parts[index]!.shown))].sort()
		return { given: how.given, replaces: how.given && replaces(outcome), givers: how.given ? shown(givers(outcome), false) : [], conditions: shown(kept, false), infeasible: shown(kept, true), routed: how.route && routed(outcome), alone: separate }
	}
	return {
		known: outcome => first(outcome, [...single.map(alone), ...causes]),
		settled: async (outcome) => {
			const single = await first(outcome, all.map(alone))
			if (single || all.length > MAX_LEFT_OUT) return single
			for (const out of all) {
				const known = ways(outcome, all.filter(index => index !== out))
				// 最後一種看得最多：它有輸入時，其他的也有。
				if (await emptyFor(outcome, known.at(-1)!)) return await first(outcome, known)
			}
			return undefined
		},
		cause: async (outcome, known) => {
			const each: number[] = []
			for (const index of all) if (await emptyFor(outcome, alone(index))) each.push(index)
			if (each.length > 0) {
				single = each
				return named(outcome, each, alone(0), each.length > 1)
			}
			const whole = ways(outcome, all)
			const start = known ?? await first(outcome, whole.slice(0, -1)) ?? whole.at(-1)!
			const { given, route: seen } = start
			const kept = await smallest(outcome, start)
			const cause: Known = { kept, given, route: seen }
			causes.splice(0, causes.length, cause, ...causes.filter(item => item !== known).slice(0, MAX_TRIED_CAUSES - 1))
			return named(outcome, kept, cause, false)
		},
	}
}

/** 一個操作選不到的結果的診斷；超過主張數量的上限、或查不出來的列成檢查沒有完成。`never` 是證明了選不到的全部結果（包括合成的檢查已經說了、這裡不報的）。 */
export async function outcomeSelectionFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver, gate: ClaimGate = claimGate('wait'), rowsSelecting: () => Promise<ReadonlySet<string>> = async () => new Set()): Promise<Readonly<{ findings: readonly CompositionFinding[]; never: ReadonlySet<string> }>> {
	const subject = outcomeSelectionSubject(world, operationId)
	const none: ReadonlySet<string> = new Set()
	if (!subject) return { findings: [], never: none }
	const look = gate.look(world, { kind: 'outcomeSelection', operation: operationId }, { node: operationId, path: '/outcomes' })
	if (withoutResult(look)) return { findings: [], never: none }
	const unfinished = { level: 'advisory' as const, kind: 'checkIncomplete' as const, code: 'operation.selection_check_incomplete' }
	const { outcomes } = world.operation(operationId)!
	if (look === 'skipped') {
		const reached = await rowsSelecting()
		const left = outcomes.filter(item => item.source !== 'environment' && !reached.has(item.id))
		return { never: none, findings: left.length === 0 ? [] : [{ ...unfinished, path: '/outcomes', message: `${claimLimitText()}, so whether any valid input selects the outcome${left.length > 1 ? 's' : ''} ${left.map(item => item.key).join(', ')} was not checked. ${addRowText(left.length > 1, await textInTheWay(world, operationId, lifecycles, left.map(item => item.id)))} (11 §7.4, D531).` }] }
	}
	const { outcomes: checked } = await checkOutcomeSelection(world, subject, lifecycles)
	const place = (ids: readonly string[]) => ({ path: `/outcomes/${outcomes.findIndex(item => item.id === ids[0])}`, target: ids[0]! })
	const keysOf = (ids: readonly string[]) => `the outcome${ids.length > 1 ? 's' : ''} ${ids.map(id => outcomes.find(item => item.id === id)!.key).join(', ')}`
	const never = checked.flatMap(item => item.status === 'never' ? [item] : [])
	const reported = never.length === 0 ? new Set<string | undefined>() : new Set((await operationCompositionFindings(world, operationId, lifecycles)).filter(item => ALREADY.has(item.code)).map(item => item.target))
	const successes = outcomes.filter(item => item.kind === 'success').length
	const reasons = never.filter(item => !reported.has(item.outcome)).map(({ outcome, cause }) => {
		const { events, kind } = outcomes.find(item => item.id === outcome)!
		const replacing = outcomes.some(item => (item.events ?? []).some(event => event.whenUnavailable === outcome))
		const existing = outcomes.filter(item => item.whenExists === outcome).map(item => item.key)
		const states = cause.routed ? [...(events?.length ? ['its events are available'] : []), ...(replacing ? ['it replaces an outcome whose event is unavailable'] : []), ...(existing.length > 0 ? [`${existing.join(' or ')}, which it replaces when the subject already exists (whenExists), is selected`] : [])] : []
		const { conditions, givers, infeasible, alone, routed, replaces } = cause
		// 只留訊息用得到的差別，說法相同的才會合成一筆。
		const given = cause.given && (givers.length > 0 || kind === 'failure')
		const leads = givers.length > 0 && (replaces || (kind === 'success' && successes > 1))
		const unrouted = given && givers.length + conditions.length + infeasible.length === 0 && !routed
		return { outcome, reason: { given, givers, conditions, infeasible, alone, states, leads, unrouted, replaces: replaces && unrouted } }
	})
	const open = checked.flatMap(item => item.status === 'unsettled' ? [{ outcome: item.outcome, reason: item.reason }] : [])
	const reached = open.length === 0 ? new Set<string>() : await rowsSelecting()
	const unsettled = await Promise.all(grouped(open.filter(item => !reached.has(item.outcome))).map(async ({ reason, ids }) => ({ ...unfinished, ...place(ids), message: `Whether any valid input selects ${keysOf(ids)} was not settled: ${reason}. ${addRowText(ids.length > 1, await textInTheWay(world, operationId, lifecycles, ids))} (11 §7.4, D531).` })))
	const findings = [
		...grouped(reasons).map(({ reason, ids }) => ({ level: 'advisory' as const, kind: 'unfinished' as const, code: 'operation.outcome_never_selected', ...place(ids), message: `No valid input selects ${keysOf(ids)} (proved): ${neverText(reason, ids.length > 1, ids.some(id => outcomes.find(item => item.id === id)!.kind === 'failure'))} (11 §7.4, D531).` })),
		...unsettled,
	]
	return { findings, never: new Set(never.map(item => item.outcome)) }
}

/** 沒查完時怎麼讓它消失：一列真的算出這個結果的例子。`text`：有只寫文字的條件擋著，列算不出來，要先寫成 Predicate。 */
const addRowText = (several: boolean, text: boolean) => `${text ? 'First write the conditions that have only text as Predicates, because a row cannot compute an outcome that depends on one of them. Then, ' : ''}${several ? `${text ? 'for' : 'For'} each of them, add` : `${text ? 'add' : 'Add'}`} an example row whose inputs give that outcome, with the outcome as an expected column; a row that computes to it shows that it can be selected`

/**
 * 這些結果裡有沒有例子列一定算不出來的，因為只有文字的條件擋著（例子列的合成，`examples-check.ts` 的 `composeOutcome`）：可能給排在前面的失敗，或它是唯一給這個結果的。換過來的結果看它換掉的每一個。
 */
async function textInTheWay(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver, ids: readonly string[]): Promise<boolean> {
	const operation = world.operation(operationId)!
	const sources = await operationOutcomeSources(world, operationId, lifecycles)
	const isText = (source: (typeof sources)[number]) => source.kind === 'anchor' && source.predicate === undefined
	const text = new Set(sources.flatMap(source => source.kind === 'anchor' && isText(source) && source.outcome !== undefined ? [source.outcome] : []))
	if (text.size === 0) return false
	const blocked = (start: (typeof operation.outcomes)[number]) => operation.outcomes.some((item, at) => text.has(item.id) && (start.kind === 'success' || at < operation.outcomes.indexOf(start)))
		|| (text.has(start.id) && !sources.some(source => !isText(source) && (source.possible === 'any' || source.possible.has(start.id))))
	return ids.some(id => operation.outcomes.filter(start => start.source !== 'environment' && leadsTo(operation, start.id, id)).every(blocked))
}

/** 原因相同的結果放在一起，照第一個結果的順序。 */
function grouped<Reason>(items: readonly Readonly<{ outcome: string; reason: Reason }>[]): readonly Readonly<{ reason: Reason; ids: readonly string[] }>[] {
	const groups = new Map<string, { reason: Reason; ids: string[] }>()
	for (const { outcome, reason } of items) {
		const key = JSON.stringify(reason)
		const group = groups.get(key)
		if (group) group.ids.push(outcome)
		else groups.set(key, { reason, ids: [outcome] })
	}
	return [...groups.values()]
}

/** 為什麼選不到、怎麼改。`leads`：來源給的是它換掉的結果，或好幾個成功的結果之一，不說「給它」；`unrouted`：沒有來源給它，也不是事件的關係。 */
type Reason = Omit<NeverCause, 'routed'> & Readonly<{ states: readonly string[]; leads: boolean; unrouted: boolean }>
function neverText({ given, replaces, givers, conditions, infeasible, alone, states, leads, unrouted }: Reason, several: boolean, failure: boolean): string {
	const [it, its] = several ? ['them', 'their'] : ['it', 'its']
	const unchecked = `, so ${its} effects and invariants are checked for no input`
	const involved = conditions.length + infeasible.length + givers.length
	const advice = (change: string) => `. ${[change, ...(failure && conditions.length > 0 ? ['reorder the failures'] : []), `remove the outcome${several ? 's' : ''}`].join(', or ')}`
	if (alone) return `each of these leaves no valid input by itself: ${[...conditions, ...infeasible.map(table => `the combinations that ${table} declares infeasible`)].join(', ')}${unchecked}${advice('Change every one of them')}`
	const outside = infeasible.length === 0 ? '' : ` outside the combinations that ${infeasible.join(' and ')} ${infeasible.length > 1 ? 'declare' : 'declares'} infeasible`
	const state = states.length === 0 ? '' : ` in a state the Lifecycle reaches where ${states.join(', or ')}`
	const change = advice(involved > 1 ? 'Change one of them' : givers.length > 0 ? `Change what gives ${it}` : involved === 1 ? 'Change it' : 'Check the events and the states of the Lifecycle')
	const together = conditions.length > 1 ? `all of ${conditions.join(', ')} at the same time` : conditions[0]
	if (leads) return `with ${[...givers, ...conditions].join(' and ')}, no valid input leads to ${it}${outside}${state}${unchecked}${change}`
	if (givers.length > 0) return `${givers.length > 1 ? `none of ${givers.join(', ')} gives` : `${givers[0]} never gives`} ${it}${together === undefined ? '' : ` when the input also passes ${together}, which would give an earlier failure`}${outside}${state}${change}`
	if (unrouted) return `no condition or permission Rule gives ${it}${replaces ? `, or an outcome that ${it} would replace` : ''}. Anchor a condition that gives ${it}, or remove the outcome${several ? 's' : ''}`
	const directly = given ? `no condition or permission Rule gives ${it} directly, and ` : ''
	if (together !== undefined) return `${directly}no valid input passes ${together}${outside}${state}${unchecked}${change}`
	if (infeasible.length > 0) return `${directly}${infeasible.join(' and ')} ${infeasible.length > 1 ? 'together declare' : 'declares'} every combination infeasible${state}${unchecked}${change}`
	return `${directly}there is no input${state}${unchecked}${change}`
}

/** 合成的檢查已經說了這個結果永遠不會回。 */
const ALREADY: ReadonlySet<string> = new Set(['operation.outcome_not_given', 'operation.outcome_shadowed'])
