import type { ExpressionInputs } from 'bedrock/expression'

import { choiceCandidates, choiceOf, pinned, plainlyImplied, sizedTo } from './choice-terms'
import { proofShare } from './check-limits'
import { claimGate, claimLimitText, withoutResult, type ClaimGate } from './claim-plan'
import type { LifecycleDomainResolver } from './decision-table-check'
import { definedSource } from './definedness'
import { closureOf, inputsAgain, inputsBack, show } from './expression-compile'
import type { ExpressionReference } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'
import type { StoredNounType } from './noun-type'
import { chosenNouns, outcomeRepaired, type StoredOutcome } from './operation'
import { choiceRules, freshConditions, freshUses, misreadPick, predicateReads } from './operation-choices'
import { undecidedIn, withoutValue, type Undecided } from './output-facts'
import { checkClaim, inPlace, outcomePremise, referencesOf, type ClaimPlace, type ConclusionCheck, type ConclusionFinding, type ConclusionVerdict, type OutcomePremise, type PickPremise, type ReplayOutcome } from './operation-conclusions'
import { referencesRead } from './operation-returns'
import { settledIf, type SampledInputs } from './expression-sampling'
import { allOf, anyOf, FALSE, isPresent, notOf, TRUE } from './stored-conditions'

/**
 * 系統自己挑的值在證明裡怎麼用，和有沒有「挑不到」（補格式組 3c；docs/rfc/research/logic-extension.md §4.3、§4.5，D464、D490 (2)、D524）。限制有哪些見 `operation-choices.ts`。
 *
 * **證明**（{@link underPicks}）：挑到的值是任意一個符合限制的值，主張對每一種挑法都要成立。讀到挑的名詞的主張，前提加上讀到的那幾個名詞的限制；沒有讀到的不加，所以寫在 `choice` 裡的別的條件不會替它排除輸入。
 * 限制對一組輸入一個值都不收時，加了限制的前提會默默排除那組輸入（夾帶前提）。所以證明用到限制時，要看下面的檢查有沒有證明每一組輸入都挑得到：
 * - 證明了：照用。
 * - 沒有：挑的值什麼都可以時（不加限制）也成立的，和限制無關，照用；不成立的，抽樣沒有找到挑不到時降成抽樣通過，找到挑不到、或沒有查完時是檢查沒有完成。
 *
 * **挑不到**（{@link checkChoice}，每個結果一個主張）：確定選到這個結果的每一組輸入，都要有一個符合限制的值。一起被限制的名詞一起看。反覆做：
 * 1. 檢查「選到這個結果的輸入都符合其中一個候選」。證明了：每一組都挑得到。
 * 2. 有反例時，在那一組上找一個符合限制的值，推廣成一個候選（某份清單某一筆的欄位、別的名詞的值、比全部都大的值、和全部都不同的值、固定的值；`choice-terms.ts`），回到 1。
 * 3. 那一組上證明了沒有值符合限制：已知矛盾（`operation.choice_impossible`，C 級）。
 *
 * 1 證不出來、抽樣也沒有反例時是抽樣通過，不報診斷，用到限制的證明降成抽樣通過；樣本是隨機的輸入，為了找候選而找到的那幾組不算。選到這個結果的樣本太少（`MIN_CHECKED_SAMPLES`，D526；`settled`，D529）、找了 {@link ROUNDS} 組還是有新的反例，
 * 或某一組上找不到、也證不出沒有時，是檢查沒有完成（`operation.choice_check_incomplete`，D 級）。求不出是不是這個結果的輸入（{@link OutcomePremise} 的 `open`）不查，那些主張本來就報檢查沒有完成。
 */
export type ChoiceSubject = Readonly<{ operation: string; outcome: string; position: number }>

/** 一起被限制的幾個名詞的結果。 */
type ChoicePart = Readonly<{ nouns: readonly string[]; verdict: ConclusionVerdict }>
/** `verdict` 是全部合起來的；`parts` 是逐組的，沒有限制要查的結果是空的。 */
export type ChoiceCheck = ConclusionCheck & Readonly<{ parts: readonly ChoicePart[] }>

/** 找幾組輸入。 */
const ROUNDS = 6
/** 讀到的清單沒有寫上限、或上限超過 {@link LARGE_LIST} 筆時，只用幾分之一的證明預算：這種題目多半證不完，用完整的預算只是把清單的筆數多試 1–3 筆，一個主張要 1–3 秒。 */
const LARGE_SHARE = 8
const LARGE_LIST = 8
/** 可取的值不超過這麼多時，證不出沒有值的那一組輸入逐一試。 */
const MAX_VALUES = 64

// ---- 限制 ----

/** 一起被限制的名詞：`held` 是全部符合，`may` 是符合或求不出符不符合（`why` 是原因）。 */
type Limited = Readonly<{ nouns: readonly string[]; held: unknown; may: unknown; why?: string }>

const limitCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<readonly Limited[]>>>>()

/** 一個結果的限制，讀到同一個名詞的放在一起。沒有讀到挑的名詞的 `choice`（B 級）不算：它限制不了挑的值，拿來當前提只會排除輸入。 */
function limitsOf(world: ExpressionWorld, operationId: string, outcome: StoredOutcome, lifecycles: LifecycleDomainResolver): Promise<readonly Limited[]> {
	let byResolver = limitCache.get(world)
	if (!byResolver) limitCache.set(world, byResolver = new WeakMap())
	let byOutcome = byResolver.get(lifecycles)
	if (!byOutcome) byResolver.set(lifecycles, byOutcome = new Map())
	let found = byOutcome.get(outcome.id)
	if (!found) byOutcome.set(outcome.id, found = computeLimits(world, operationId, outcome, lifecycles))
	return found
}

async function computeLimits(world: ExpressionWorld, operationId: string, outcome: StoredOutcome, lifecycles: LifecycleDomainResolver): Promise<readonly Limited[]> {
	const picked = new Set(chosenNouns(outcome))
	const parts: Readonly<{ nouns: readonly string[]; held: unknown; open?: Undecided }>[] = []
	for (const { predicate } of choiceRules(world, operationId, outcome.id)) {
		const nouns = predicateReads(world, predicate, picked)
		if (nouns.length === 0) continue
		const node = { predicate }
		const defined = definedSource(world, node)
		const unread = await undecidedIn(world, referencesOf({ holds: node }), lifecycles)
		const open = withoutValue(defined, `the Predicate ${world.keyOf(predicate) ?? predicate} of a choice Rule`, unread)
		parts.push({ nouns, held: allOf([defined, ...(unread === undefined ? [] : [notOf(unread.predicate)]), node]), ...(open === undefined ? {} : { open }) })
	}
	for (const held of freshConditions(world, operationId, outcome)) parts.push({ nouns: referencesRead(world, referencesOf({ holds: held }), picked), held })
	const groups: { nouns: Set<string>; parts: typeof parts }[] = []
	for (const part of parts) {
		const joined = groups.filter(group => part.nouns.some(noun => group.nouns.has(noun)))
		for (const group of joined) groups.splice(groups.indexOf(group), 1)
		groups.push({ nouns: new Set([...joined.flatMap(group => [...group.nouns]), ...part.nouns]), parts: [...joined.flatMap(group => group.parts), part] })
	}
	return groups.map(({ nouns, parts }) => {
		const why = parts.flatMap(part => part.open?.why ?? [])
		return {
			nouns: [...nouns].sort(),
			held: allOf(parts.map(part => part.held)),
			may: allOf(parts.map(part => part.open === undefined ? part.held : anyOf([part.held, part.open.predicate]))),
			...(why.length === 0 ? {} : { why: why.join('; ') }),
		}
	})
}

/** 前提加上這些限制：確定的部分要符合；求不出符不符合的，和求不出是不是這個結果的一樣不能當成沒有。 */
function limited(premise: Extract<OutcomePremise, { status: 'complete' }>, limits: readonly Limited[]): Extract<OutcomePremise, { status: 'complete' }> {
	const held = allOf(limits.map(limit => limit.held))
	const may = allOf(limits.map(limit => limit.may))
	const why = limits.flatMap(limit => limit.why ?? [])
	return {
		...premise,
		certain: allOf([premise.certain, held]),
		possible: allOf([premise.possible, may]),
		open: [
			...premise.open.map(part => ({ ...part, predicate: allOf([part.predicate, may]), ...(part.within === undefined ? {} : { within: allOf([part.within, may]) }) })),
			...(why.length === 0 ? [] : [{ predicate: allOf([premise.possible, may, notOf(held)]), why: `${why.join('; ')}, so whether the picked values conform is not known there (D524)` }]),
		],
	}
}

/**
 * 在選到這個結果的前提下證明一個主張，`references` 是主張讀的東西（見檔頭「證明」）。主張沒有讀到系統挑的名詞時就是 `prove(premise)`。
 */
export async function underPicks<Check extends ConclusionCheck>(world: ExpressionWorld, subject: Readonly<{ operation: string; outcome: string }>, premise: Extract<OutcomePremise, { status: 'complete' }>, references: readonly ExpressionReference[], lifecycles: LifecycleDomainResolver, replay: ExpressionInputs | undefined, prove: (premise: Extract<OutcomePremise, { status: 'complete' }>) => Promise<Check>): Promise<Check> {
	const outcome = world.operation(subject.operation)?.outcomes.find(item => item.id === subject.outcome)
	if (!outcome?.choices) return prove(premise)
	const read = new Set(referencesRead(world, references, new Set(chosenNouns(outcome))))
	if (read.size === 0) return prove(premise)
	const settled = (check: Check, verdict: ConclusionVerdict, cost = 0): Check => ({ ...check, verdict, cost: check.cost + cost })
	const misread = misreadPick(world, subject.operation, subject.outcome)
	const limits = (await limitsOf(world, subject.operation, outcome, lifecycles)).filter(limit => limit.nouns.some(noun => read.has(noun)))
	const nouns = new Set(limits.flatMap(limit => limit.nouns))
	/** 成立的結果帶上是對哪些挑法成立（覆蓋寫在主張裡）。 */
	const forPicks = (check: Check, by: Pick<PickPremise, 'rules' | 'fresh' | 'reach'> = { rules: [], fresh: [] }): Check => check.verdict.status !== 'proved' && check.verdict.status !== 'sampled' ? check : { ...check, verdict: { ...check.verdict, picks: { nouns: [...read].sort(), ...by } } }
	const used = {
		rules: choiceRules(world, subject.operation, subject.outcome).filter(({ predicate }) => predicateReads(world, predicate, nouns).length > 0).map(({ rule, predicate }) => ({ rule, predicate })),
		fresh: freshUses(world, subject.operation, outcome).filter(use => nouns.has(use.noun) && use.lists.length > 0).map(({ noun, lists }) => ({ noun, lists })),
	}
	if (misread === undefined && limits.length === 0) return forPicks(await prove(premise))
	const first = await prove(limited(premise, limits))
	if (misread !== undefined) return settled(first, { status: 'incomplete', reason: misread })
	const { status } = first.verdict
	if (replay || status === 'counterexample' || status === 'incomplete' || status === 'skipped') return forPicks(first, used)
	const asked = choiceSubject(world, subject.operation, subject.outcome)
	if (asked === undefined) return settled(first, { status: 'incomplete', reason: `the outcome ${outcome.key} cannot be read (validate reports it)` })
	// 拿那個主張自己的內容算（{@link ClaimPlace}），和它自己報的一定相同。
	const choice = await checkChoice(world, asked, lifecycles)
	const open = choice.parts.filter(part => part.nouns.some(noun => nouns.has(noun)) && part.verdict.status !== 'proved' && part.verdict.status !== 'vacuous')
	if (open.length === 0) return forPicks(first, used)
	// 加了限制都證不出來的，不加也證不出來。
	const free = status === 'sampled' ? undefined : await prove(premise)
	if (free?.verdict.status === 'proved') return forPicks(settled(free, free.verdict, first.cost))
	const cost = free?.cost ?? 0
	const unmet = open.find(part => part.verdict.status !== 'sampled')
	if (unmet === undefined) return status === 'proved' ? forPicks(settled(first, open[0]!.verdict, cost), { ...used, reach: 'sampled' }) : forPicks(settled(first, first.verdict, cost), used)
	const names = unmet.nouns.map(noun => world.keyOf(noun) ?? noun).join(', ')
	// 只是檢查到的輸入太少的，和那個主張自己一樣算查完了（D529）。
	const few = open.every(({ verdict }) => verdict.status === 'sampled' || (verdict.status === 'incomplete' && verdict.settled === true))
	return settled(first, { status: 'incomplete', ...settledIf(few), reason: unmet.verdict.status === 'counterexample'
		? `it holds only because the choice of ${names} is assumed to conform, and for some inputs no value conforms (reported as operation.choice_impossible), so those inputs were left out`
		: `it holds only because the choice of ${names} is assumed to conform, and whether some value always conforms was not settled, so inputs may have been left out` }, cost)
}

// ---- 挑不到 ----

/** 一個操作要查的結果：有 `choices`、內容讀得懂，而且有限制。 */
export function choiceSubjects(world: ExpressionWorld, operationId: string): readonly ChoiceSubject[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	return operation.outcomes.flatMap((outcome, at) => choiceSubject(world, operationId, outcome.id) ? [{ operation: operationId, outcome: outcome.id, position: at }] : [])
}

export function choiceSubject(world: ExpressionWorld, operationId: string, outcomeId: string): ChoiceSubject | undefined {
	const operation = world.operation(operationId)
	const position = operation?.outcomes.findIndex(item => item.id === outcomeId) ?? -1
	const outcome = operation?.outcomes[position]
	if (!outcome?.choices || operation!.deleted || outcomeRepaired(outcome)) return undefined
	const picked = new Set(chosenNouns(outcome))
	return choiceRules(world, operationId, outcomeId).some(rule => predicateReads(world, rule.predicate, picked).length > 0) || freshConditions(world, operationId, outcome).length > 0 ? { operation: operationId, outcome: outcomeId, position } : undefined
}

const cache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<ChoiceCheck>>>>()

/** 一個結果有沒有挑不到的輸入（見檔頭；依世界、Lifecycle 解析器快取）。 */
export function checkChoice(world: ExpressionWorld, subject: ChoiceSubject, lifecycles: LifecycleDomainResolver, where: ClaimPlace = 'executor'): Promise<ChoiceCheck> {
	let byResolver = cache.get(world)
	if (!byResolver) cache.set(world, byResolver = new WeakMap())
	let bySubject = byResolver.get(lifecycles)
	if (!bySubject) byResolver.set(lifecycles, bySubject = new Map())
	const { operation, outcome } = subject
	const key = `${operation}\u0000${outcome}`
	let found = bySubject.get(key)
	if (!found) bySubject.set(key, found = inPlace(where, world, { kind: 'choice', operation, outcome }, () => computeChoice(world, subject, lifecycles), () => bySubject.delete(key)))
	return found
}

/** 另一份內容上挑不到的輸入，在這裡是不是也挑不到（`replay.ts`）。 */
export async function replayChoice(world: ExpressionWorld, subject: ChoiceSubject, lifecycles: LifecycleDomainResolver, inputs: ExpressionInputs): Promise<ReplayOutcome> {
	const premise = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	const outcome = world.operation(subject.operation)!.outcomes.find(item => item.id === subject.outcome)!
	if (premise.status !== 'complete' || misreadPick(world, subject.operation, subject.outcome) !== undefined) return 'unknown'
	const selected = await holdsAt(world, premise.certain, inputs, lifecycles)
	if (selected !== true) return selected === false && premise.open.length === 0 ? 'holds' : 'unknown'
	let known = true
	for (const limit of await limitsOf(world, subject.operation, outcome, lifecycles)) {
		const search = searchOf(world, premise.certain, limit, lifecycles)
		const settled = await search.at(inputsBack(world, inputs) as SampledInputs)
		if (settled.kind === 'none') return 'broken'
		if (settled.kind === 'open') known = false
	}
	return known ? 'holds' : 'unknown'
}

async function computeChoice(world: ExpressionWorld, subject: ChoiceSubject, lifecycles: LifecycleDomainResolver): Promise<ChoiceCheck> {
	const outcome = world.operation(subject.operation)!.outcomes.find(item => item.id === subject.outcome)!
	const stopped = (reason: string): ChoiceCheck => ({ verdict: { status: 'incomplete', reason }, cost: 0, parts: [{ nouns: chosenNouns(outcome), verdict: { status: 'incomplete', reason } }] })
	const premise = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	if (premise.status !== 'complete') return stopped(premise.reason)
	const misread = misreadPick(world, subject.operation, subject.outcome)
	if (misread !== undefined) return stopped(misread)
	const parts: ChoicePart[] = []
	let cost = 0
	for (const limit of await limitsOf(world, subject.operation, outcome, lifecycles)) {
		const search = searchOf(world, premise.certain, limit, lifecycles)
		parts.push({ nouns: limit.nouns, verdict: await search.all() })
		cost += search.cost()
	}
	const worst = (['counterexample', 'incomplete', 'vacuous', 'sampled'] as const).flatMap(status => parts.find(part => part.verdict.status === status) ?? [])[0]
	return { verdict: worst?.verdict ?? { status: 'proved' }, cost, parts }
}

/** 一個條件在一組輸入上成不成立；求不出來時是 undefined。 */
async function holdsAt(world: ExpressionWorld, condition: unknown, inputs: ExpressionInputs, lifecycles: LifecycleDomainResolver): Promise<boolean | undefined> {
	if (condition === TRUE || condition === FALSE) return condition === TRUE
	// 問「一定不成立」：有反例就是成立，前提不成立就是不成立。
	const { verdict } = await checkClaim(world, condition, { holds: FALSE }, lifecycles, [], 'property', inputs)
	return verdict.status === 'counterexample' ? true : verdict.status === 'vacuous' ? false : undefined
}

/** 在一組輸入上：挑得到（`condition` 是推廣的候選，推廣不了時沒有）、證明了挑不到，或沒有定下來。 */
type Settled = Readonly<{ kind: 'some'; condition?: unknown } | { kind: 'none' } | { kind: 'open'; reason: string }>

function searchOf(world: ExpressionWorld, certain: unknown, { nouns, held, may, why }: Limited, lifecycles: LifecycleDomainResolver) {
	let cost = 0
	const closure = closureOf(world, [], referencesOf({ holds: allOf([certain, held, may]) }))
	// 找到的輸入要有限制讀的每一個名詞和狀態，才能在上面求值。
	const given = [...closure.nouns].filter(noun => !closure.typeOnly.has(noun) && !nouns.includes(noun)).sort()
	const states = [...closure.states.values()].map(({ lifecycleId, member, states: all }) => ({ state: { lifecycleId, ...(member ? { member } : {}) }, in: [...all] }))
	/** 限制不讀輸入（決策表的輸出也算輸入）：一組輸入上挑得到的值每一組都挑得到。 */
	const limits = closureOf(world, [], referencesOf({ holds: held }))
	const fixed = limits.states.size === 0 && limits.outputs.size === 0 && [...limits.nouns].every(noun => limits.typeOnly.has(noun) || nouns.includes(noun))
	const names = nouns.map(noun => world.keyOf(noun) ?? noun).join(', ')
	const large = [...closure.nouns].some((noun) => {
		const type = world.noun(noun)?.type
		return !closure.typeOnly.has(noun) && type?.type === 'list' && (type.maxItems ?? Infinity) > LARGE_LIST
	})
	const budget = large ? proofShare(LARGE_SHARE) : undefined
	/** 選到這個結果的輸入是不是都符合其中一個候選；找到的反例要有每一個名詞的值，沒有讀到的名詞不會在反例裡。 */
	const uncovered = async (covered: readonly unknown[]) => {
		const checked = await checkClaim(world, allOf([certain, ...given.map(noun => mentioned(world, noun)), ...states]), { holds: anyOf(covered), given }, lifecycles, [], 'property', undefined, budget)
		cost += checked.cost
		return checked.verdict
	}
	/** 一組輸入（`near` 是清單的筆數照它的內容）上，找一個符合條件的值。 */
	const pickedAt = async (near: ExpressionWorld, condition: unknown) => {
		const checked = await checkClaim(near, condition, { holds: FALSE, given }, lifecycles)
		cost += checked.cost
		return checked.verdict
	}
	const never = (verdict: ConclusionVerdict) => verdict.status === 'vacuous' || verdict.status === 'proved'
	const holds = (condition: unknown, inputs: ExpressionInputs) => {
		cost += 1
		return holdsAt(world, condition, inputs, lifecycles)
	}
	let known: readonly unknown[] | undefined
	const candidates = () => known ??= choiceCandidates(world, nouns, held, referencesOf({ holds: held }))

	const at = async (shown: SampledInputs): Promise<Settled> => {
		const inputs = inputsAgain(world, shown)
		for (const condition of candidates()) if (await holds(condition, inputs) === true) return { kind: 'some', condition }
		const here = Object.fromEntries(Object.entries(shown).filter(([noun]) => given.includes(noun)))
		const others = Object.fromEntries(Object.entries(shown).filter(([noun]) => !nouns.includes(noun)))
		// 讀到決策表的輸出、沒有別的輸入可以列時，不能說每一組輸入都這樣。
		const unlisted = closure.outputs.size > 0 && Object.keys(others).length === 0
		const text = unlisted ? 'for some output of a decision table the limits read' : shownAt(world, others)
		// 輸出由名詞讀時，表和輸入的關係在前提裡，多半查得出來。
		const fix = unlisted ? '. In the limits, read the output through a noun whose definedBy is that output: then this can often be settled' : ''
		const near = sizedTo(world, here)
		const pin = pinned(near, here)
		const notFound: Settled = { kind: 'open', reason: `${text}, no value of ${names} that conforms was found, and it was not proved that there is none${fix}` }
		/** 有的值求不出符不符合。 */
		const unsure: Settled = why === undefined ? notFound : { kind: 'open', reason: `${text}, no value of ${names} is known to conform: ${why}${fix}` }
		const found = await pickedAt(near, allOf([pin, held]))
		if (found.status === 'counterexample') {
			const picked = Object.fromEntries(nouns.map(noun => [noun, found.inputs[noun] ?? null]))
			if (await holds(held, { ...inputs, ...inputsAgain(world, picked) } as ExpressionInputs) === true) {
				// 換上這個值之後可能編譯不過（例如 enum 的字面值和不可能相同的字面值比）：在這組輸入上不成立的不當候選。
				const condition = choiceOf(world, held, new Map(Object.entries(picked)))
				return { kind: 'some', ...(condition !== undefined && await holds(condition, inputs) === true ? { condition } : {}) }
			}
		}
		else if (never(found)) {
			if (may === held || never(await pickedAt(near, allOf([pin, may])))) return { kind: 'none' }
			return unsure
		}
		const values = valuesOf(world, nouns)
		if (values !== undefined) {
			let every = true
			for (const picked of values) {
				if (await holds(held, { ...inputs, ...picked } as ExpressionInputs) === true) return { kind: 'some' }
				if (await holds(may, { ...inputs, ...picked } as ExpressionInputs) !== false) every = false
			}
			return every ? { kind: 'none' } : unsure
		}
		return notFound
	}

	const all = async (): Promise<ConclusionVerdict> => {
		if (candidates().some(condition => condition === TRUE || plainlyImplied(world, certain, condition))) return { status: 'proved' }
		const covered: unknown[] = []
		while (covered.length < ROUNDS) {
			const verdict = await uncovered(covered)
			if (never(verdict)) return { status: covered.length === 0 ? 'vacuous' : 'proved' }
			if (verdict.status === 'sampled' || verdict.status === 'incomplete') return verdict
			if (verdict.status !== 'counterexample') return { status: 'incomplete', reason: 'the limits were not checked' }
			const settled = await at(verdict.inputs)
			if (settled.kind === 'open') return { status: 'incomplete', reason: settled.reason }
			if (settled.kind === 'none') return { status: 'counterexample', found: 'proof', inputs: Object.fromEntries(Object.entries(verdict.inputs).filter(([noun]) => !nouns.includes(noun))), minimal: false }
			if (settled.condition === undefined && fixed) return { status: 'proved' }
			if (settled.condition === undefined) return { status: 'incomplete', reason: `a value of ${names} that conforms was found ${shownAt(world, verdict.inputs)}, and what conforms for other inputs cannot be written out yet (a pick of a record, a list or a set, or limits that read it through a decision table, a record or a list formula)` }
			covered.push(settled.condition)
		}
		return { status: 'incomplete', reason: `inputs that need another value of ${names} kept turning up: a value that conforms was found for each of the ${ROUNDS} tried, and whether there always is one was not proved` }
	}
	return { at, all, cost: () => cost }
}

/** 「在這組輸入上」，名詞寫名稱；限制和條件都不讀輸入時沒有東西可以列。 */
const shownAt = (world: ExpressionWorld, inputs: SampledInputs) => Object.keys(inputs).length === 0 ? 'whatever the inputs are' : `for ${show(world, Object.fromEntries(Object.entries(inputs).map(([noun, value]) => [world.keyOf(noun) ?? noun, value])))}`

/** 讀到這個名詞、一定成立的條件。 */
function mentioned(world: ExpressionWorld, noun: string): unknown {
	const type = world.noun(noun)?.type
	if (type?.optional) return { op: 'any', args: [isPresent({ noun }), { op: 'not', args: [isPresent({ noun })] }] }
	return type?.type === 'list' ? { op: 'gte', args: [{ op: 'count', list: noun }, { literal: { type: 'integer', value: '0' } }] } : { op: 'eq', args: [{ noun }, { noun }] }
}

/** 這幾個名詞可取的每一組值（編譯後的寫法）；太多、或列不出來時是 undefined。 */
function valuesOf(world: ExpressionWorld, nouns: readonly string[]): readonly Readonly<Record<string, unknown>>[] | undefined {
	let found: readonly Readonly<Record<string, unknown>>[] = [{}]
	for (const noun of nouns) {
		const values = listed(world.noun(noun)?.type)
		if (values === undefined || found.length * values.length > MAX_VALUES) return undefined
		found = found.flatMap(picked => values.map(value => ({ ...picked, [lifecycleCompiledName(noun)]: value })))
	}
	return found
}

function listed(type: StoredNounType | undefined): readonly unknown[] | undefined {
	const none = type?.optional ? [null] : []
	if (type?.type === 'boolean') return [true, false, ...none]
	if (type?.type === 'enum') return [...type.values.map(item => lifecycleCompiledName(item.id)), ...none]
	if (type?.type !== 'integer' || type.min === undefined || type.max === undefined) return undefined
	const [min, max] = [BigInt(type.min), BigInt(type.max)]
	return max - min >= BigInt(MAX_VALUES) ? undefined : [...Array.from({ length: Number(max - min) + 1 }, (_, at) => String(min + BigInt(at))), ...none]
}

// ---- 診斷 ----

/**
 * 一個操作挑不到的診斷（位置是 `/outcomes/<i>/choices`，`target` 是名詞）；超過主張數量的上限的列成檢查沒有完成。`never` 是證明了沒有輸入選得到的結果（`outcome-selection.ts` 的
 * `outcomeSelectionFindings`）：沒有一次會挑，所以查不完也不報（D531）。只在組診斷時看，兩個主張各自算。
 */
export async function choiceCheckFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver, gate: ClaimGate = claimGate('wait'), never: ReadonlySet<string> = new Set()): Promise<readonly ConclusionFinding[]> {
	const findings: ConclusionFinding[] = []
	for (const subject of choiceSubjects(world, operationId)) {
		const outcome = world.operation(operationId)!.outcomes[subject.position]!
		const path = `/outcomes/${subject.position}/choices`
		const named = (nouns: readonly string[]) => nouns.map(noun => world.keyOf(noun) ?? noun).join(', ')
		const base = { level: 'advisory' as const, path }
		const [target] = chosenNouns(outcome)
		const look = gate.look(world, { kind: 'choice', operation: operationId, outcome: subject.outcome }, { node: operationId, path, target: target! })
		if (withoutResult(look)) continue
		if (look === 'skipped') {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'operation.choice_check_incomplete', target: target!, message: `${claimLimitText()}, so whether the system can always pick ${named(chosenNouns(outcome))} in the outcome ${outcome.key} was not checked (11 §7.4, D524).`, sampling: { claim: 'choice', budgetExhausted: true } })
			continue
		}
		for (const { nouns, verdict } of (await checkChoice(world, subject, lifecycles)).parts) {
			if (verdict.status === 'counterexample') findings.push({
				...base,
				kind: 'knownContradiction',
				code: 'operation.choice_impossible',
				target: nouns[0]!,
				message: `The outcome ${outcome.key} is selected and no value of ${named(nouns)} meets its limits (the choice Rules and fresh) ${shownAt(world, verdict.inputs)}. Loosen the limits or the type, or give these inputs another outcome with a condition (11 §7.4, D524).`,
				sampling: { claim: 'choice', inputs: verdict.inputs, minimal: verdict.minimal, found: verdict.found },
			})
			else if (verdict.status === 'incomplete' && !never.has(subject.outcome)) findings.push({ ...base, kind: 'checkIncomplete', code: 'operation.choice_check_incomplete', target: nouns[0]!, message: `Whether the system can always pick ${named(nouns)} in the outcome ${outcome.key} was not settled: ${verdict.reason} (11 §7.4, D524).`, sampling: { claim: 'choice', ...settledIf(verdict.settled === true) } })
		}
	}
	return findings
}
