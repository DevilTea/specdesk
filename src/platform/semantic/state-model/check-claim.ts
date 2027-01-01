import { UNKNOWN_VALUE } from 'bedrock/expression'
import { checkTransitions, createTransitionGraph, type TransitionClaim, type TransitionReasons, type TransitionResult, type TransitionTrace, type TransitionTruth } from 'bedrock/transitions'

import { claimConditions, claimSubjects, type ClaimCondition, type RuleClaim } from '../claim-format'
import type { ExpressionWorld } from '../expression-world'
import { listChange, wholeFormula } from '../list-map'
import { INITIAL_FIELD, OUTSIDE_FIELD } from '../noun-state'
import { beyondOf } from './beyond'
import { compileConditions, type ClaimConditions } from './conditions'
import { constructsUsed, notCompared, type Construct } from './constructs'
import { coverageOf, type Coverage } from './coverage'
import { createEvaluator, type Evaluator } from './evaluate'
import { exhaustionOf } from './exhausted'
import { factsOf, givenRead, readPlaces, type Facts } from './facts'
import { nameKind } from './links'
import type { View } from './moment'
import { largest, minus as negated, order, over, plus, smallest, stepOf, whole, type NumericType } from './numbers'
import { FIXED_FROM, mapNames, nameOf, NO_NAMES, normalise, rename, sameGroup, textOf, type Names, type Renaming } from './names'
import { othersMatter } from './others'
import { distinctReasons, reasonOf, reasonText, type Reason } from './reasons'
import { relevantTo, textsSpentUnseen, wordKind, type Relevant } from './relevant'
import { stateSystem, type Asked, type Crowd, type Label, type State, type System, type What } from './system'
import { premisesOf } from './premise'
import { createStepper } from './step'
import { creatorsOf, environmentTouches, identifies, lifecycleSubject, operationTouches, ownerOf } from './subjects'
import { partialValues, type PartialValues } from './taint'
import { thresholdsOf, unsolved, type Missed, type Stopped } from './thresholds'
import { nounPlace, placeKey, type Place } from './terms'
import { textFormat, unlikeTexts } from './texts'
import { identitiesOf, valuesOf, type Bounds, type Values } from './values'

/**
 * 回答一條主張（17 §2、§5〔共識：D501、D555〕）：走過範圍裡的每一個狀態。寧可說沒有查完，不能說錯（D523）。
 *
 * 別的主體做的事有關係時分兩段（17 §5.1「要放幾個主體」）：先只放主張說的那一個，別的主體的資料當成不知道；查不出來時每一種真的放 2 個，再不行放 3 個。
 *
 * 還沒有做的（計畫 §3.3，後面的 PR）：封頂、先少放資料。碰到時都是沒有查完。
 */

/** 結論只在哪個範圍裡算數（17 §5.1）；一項都沒有才是證明。 */
export type Limit =
	/** 清單最多幾筆、數字最多到多少：擋下過操作的那幾份。 */
	| Readonly<{ kind: 'rows'; noun: string; most: number }>
	/** 每一種主體最多幾個；`subject` 是它的 Lifecycle 或名詞。 */
	| Readonly<{ kind: 'subjects'; subject: string; most: number }>
	| Readonly<{ kind: 'number'; place: string }>
	/** 只試了幾個值的：操作的參數、挑的值，或起點、外面決定的值、主張的 `for`（沒有 `operation`）。 */
	| Readonly<{ kind: 'values'; noun: string; operation?: string }>
	| Readonly<{ kind: 'setting'; noun: string }>
	| Readonly<{ kind: 'start'; noun: string }>
	/** 值有限、但是至少有 2 的 63 次方個的文字，當成用不完（D564 (4)）：用 `fresh` 挑的，或指出主體的。這是假設，不影響「走不到」的反例。 */
	| Readonly<{ kind: 'treated_as_endless'; noun: string }>
	/** 編號之間當成不會重複，和是哪幾種編號（`placeKey`）：整數的（D559），或文字的可能被看不到的地方用掉（D585 (6)(7)）。 */
	| Readonly<{ kind: 'names_apart'; nouns: readonly string[] }>

export type Trace = Readonly<{
	start: State
	steps: readonly Readonly<{ label: Label; state?: State | undefined; doubts?: readonly Reason[] }>[]
	/** `absence`：從第幾個時刻開始看。 */
	watchedFrom?: number | undefined
	/** 主張說的主體叫什麼，和 `for` 的值。 */
	asked: Asked
}>

type Walked = Readonly<{
	/** 每份清單最後一次放了幾筆，每一種主體放了幾個。 */
	rows: ReadonlyMap<string, number>
	/** 全部走過幾個狀態。 */
	states: number
}>
/** 主張說的主體叫這幾個名字時，每一種走法上都不會都有，所以不問（17 §2〔共識：D588、D592〕）；只列決定得了的那幾種。 */
export type Excluded = ReadonlyMap<string, unknown>
/**
 * 確定走得到的不合型別（17 §5.4）：哪個操作的哪個結果讓哪個名詞超出，和怎麼走到；最後一步就是它，做完之後沒有狀態。整條走法都確定才列，所以沒有列不代表沒有：可能只是還沒看到、或看不出來。
 */
export type OutOfRange = Readonly<{ operation: string; outcome: string; noun: string; trace: Trace }>
export type ClaimAnswer = Walked & Readonly<{ outOfRange?: readonly OutOfRange[] }> & (
	| Readonly<{ status: 'holds'; limits: readonly Limit[]; /** 沒有問的主體。 */ excluded?: readonly Excluded[]; vacuous?: 'subject' | 'premise' | 'unsure' | undefined; trace?: Trace | undefined }>
	/** `asked`：`reachability` 走不到的是哪一組（有 `for` 時）。走不到沒有走法可以附，只看答案看不出是哪一組；有好幾組時是最先問到的。其他種類的走法自己帶。 */
	| Readonly<{ status: 'fails'; vacuous?: 'subject' | undefined; trace?: Trace | undefined; asked?: Asked }>
	| Readonly<{ status: 'undecided'; reasons: readonly Reason[]; possible?: Trace | undefined }>
)

export type ClaimCheckOptions = Readonly<{
	/** 對照過的寫法；測試才換。 */
	compared?: ReadonlySet<Construct>
	/** 有 A、B 級的錯的資源或元素（ID）。 */
	invalid?: ReadonlySet<string>
	maxStates?: number
	/** 最多幾毫秒的 CPU。 */
	maxTime?: number
	/** 每份清單先放幾筆。 */
	rows?: number
	/** 每一種主體先放幾個；測試用來分辨是不是放得不夠多造成的。 */
	subjects?: number
	/** 每一個會自己加減的數，上下限各多放多少；測試用來分辨是不是限定大小造成的。 */
	margin?: number
}>

/** 計畫 §3.3 的上限：一條主張 10 秒 CPU、300,000 個狀態。 */
const MAX_STATES = 300_000
const MAX_TIME = 10_000
const ROWS = 2
/** `value_unknown` 的 `detail`：兩邊的文字型別寫法不同，把兩邊寫成一樣就比得出來（17 §5.1〔共識：D564 (5)〕）。 */
export const UNLIKE_TEXTS = 'text_types_differ'
/** 走到「不知道會變成什麼」的那一步是別的主體做的（17 §5.6）。 */
export const OTHER_SUBJECT = 'other_subject'
/** 每一種主體先真的放幾個，最多幾個（17 §5.1）。 */
const SUBJECTS = 2
const MOST_SUBJECTS = 3
/** 只放主張說的那一個的那一段，最多用掉多少預算。 */
const ALONE = 0.3
/** 起點最多列幾個；更多的只走列出來的，找得到確定的答案才算數。 */
const MAX_STARTS = 50_000
/** `recoverability` 放大找反例，最多多走幾個狀態（D585 (3)）。真實的主張量到的，C2 是 162 個、C3 是 22 個；A4 和 F3 被兩組限定擋住、不會走到這裡，全部一起放大時是 1,874 和 3,580 個。 */
const MAX_BACK_STATES = 5_000
/** 要問好幾組時，先每一組走多少個狀態找反例（{@link Search.shallow}）。 */
const SHALLOW = 200
/** 加筆數再試最多幾次。 */
const MAX_TRIES = 40

export function checkClaim(world: ExpressionWorld, claim: RuleClaim, rule: string, options: ClaimCheckOptions = {}): ClaimAnswer {
	const none: Walked = { rows: new Map(), states: 0 }
	const undecided = (reasons: readonly Reason[]): ClaimAnswer => ({ ...none, status: 'undecided', reasons: distinctReasons(reasons) })
	const kind = claim.claim.kind
	if (kind !== 'invariant' && kind !== 'reachability' && kind !== 'recoverability' && kind !== 'absence') return undecided([{ code: 'construct_not_compared', rule, detail: `claim.kind:${String(kind)}` }])
	const relevant = relevantTo(world, claim)
	const facts = factsOf(world, relevant, claim)
	const evaluator = createEvaluator(world)

	// ---- 不往下查的 ----
	const early: Reason[] = [...relevant.ownerMissing].sort().map(noun => ({ code: 'owner_missing', noun }))
	if (options.invalid) for (const id of involved(relevant, facts, rule)) if (options.invalid.has(id)) early.push({ code: 'spec_invalid', noun: id })
	for (const construct of notCompared(constructsUsed(world, relevant, claim, rule), options.compared).keys()) early.push({ code: 'construct_not_compared', detail: construct })
	for (const operation of relevant.operations.keys()) if (operationTouches(world, operation).createdAndChanged.size > 0) early.push({ code: 'subject_unclear', operation })
	const conditions = compileConditions(world, evaluator, claim)
	if (!conditions) early.push({ code: 'spec_invalid', rule })
	if (early.length > 0) return undecided(early)
	const values = valuesOf(world, facts, relevant, claim)
	// 型別的寫法不同的兩個文字比不出相不相等（D564 (5)）。一碰到就整條沒有查完：比 RFC 寫的保守，不會說錯。
	const unlike = unlikeTexts(world, facts).map(({ comparison: { context, claim: field }, places }): Reason => ({ code: 'value_unknown', ...context.at, nouns: places.map(placeKey).sort(), detail: UNLIKE_TEXTS, ...field ? { comparison: field } : {} }))
	if (unlike.length > 0) return undecided(distinctReasons(unlike))
	if (values.unclear.length > 0) return undecided(values.unclear.map(detail => ({ code: 'construct_not_compared', detail })))
	if (values.unsupported.length > 0) return undecided(values.unsupported.map(noun => ({ code: 'values_not_covered', noun })))
	const search = new Search({ world, claim, kind, relevant, facts, evaluator, conditions: conditions!, values }, options)
	const uncounted = search.uncounted()
	if (uncounted.length > 0) return undecided(uncounted)
	const answer = search.answer()
	const outOfRange = [...search.outOfRange.values()]
	return outOfRange.length > 0 ? { ...answer, outOfRange } : answer
}

type Undecided = Extract<TransitionResult<State, Label>, { status: 'undecided' }>
/** 還有 `reasons` 這些限定時，確定走不到改成沒有查完；沒有限定時是 undefined。 */
const undecidedFrom = ({ states, edges, losses, omitted }: TransitionResult<State, Label>, reasons: readonly Reason[]): Undecided | undefined => reasons.length === 0 ? undefined : { states, edges, losses, omitted, status: 'undecided', reasons: reasons.map(reasonText) }

type Kind = 'invariant' | 'reachability' | 'recoverability' | 'absence'
type Subject = Readonly<{ world: ExpressionWorld; claim: RuleClaim; kind: Kind; relevant: Relevant; facts: Facts; evaluator: Evaluator; conditions: ClaimConditions; values: Values }>
/** 清單的筆數和數字的上下限。 */
type Larger = Readonly<{ rows: ReadonlyMap<string, number>; bounds: Bounds }>
/** 一種筆數走完的結果。`blocked` 是擋下過操作、或碰不到門檻的清單：加一筆再試可能有用。`stopped` 是 `recoverability` 走得到、被擋下來的步。 */
type Attempt = Readonly<{ answer: ClaimAnswer; blocked: readonly string[]; spent: boolean; stopped?: readonly Stopped[] }>
/** 碰不到門檻的原因；同一個限定已經說得出是哪一個比較的，不再單獨列一次，不知道的是什麼照樣列。 */
const missedReasons = (missed: readonly Missed[]): readonly Reason[] => distinctReasons(missed.flatMap(item => [...item.wrong && missed.some(other => !other.wrong && item.by.every(key => other.by.includes(key))) ? [] : [item.reason], ...item.doubts ?? []]))
/** 放大重走時要再看的：哪幾個比較、哪幾個限定放大了；`states` 是這一次最多走幾個狀態，沒有就看整條主張剩下的。 */
type Counter = Readonly<{ again: readonly Missed[]; larger: ReadonlySet<string>; states?: number }>
/** 走一次的結果。`short` 是擋下過操作、又還沒到型別上下限的數；`again` 是要放大一次重走的比較，和擋住它的限定。 */
type Walk = Attempt & Readonly<{ short: readonly string[]; again: readonly Missed[] }>
/** 擋住同一步的限定一起放大，不同步的分開；一組包含另一組時只放大大的（D584 (1)）。 */
const togetherOf = (steps: readonly Stopped[]): readonly (readonly string[])[] => {
	const groups = [...new Map(steps.map(step => [JSON.stringify([...step.keys()].sort()), [...step.keys()]])).values()]
	return groups.filter(by => !groups.some(other => other.length > by.length && by.every(key => other.includes(key))))
}

class Search {
	private readonly started = cpu()
	private readonly maxTime: number
	private readonly maxStates: number
	private states = 0
	/** 每份清單一次最多加幾筆；主體一次建立一個。 */
	private readonly additions: ReadonlyMap<string, number>
	private readonly partial: PartialValues
	private readonly asked: readonly Asked[]
	/** 做的事和主張有關係的別的主體，和現在怎麼放。 */
	private readonly others: readonly string[]
	private crowd: Crowd
	private readonly mostSubjects: number
	/** 到這裡為止最多用多少預算。 */
	private until: Readonly<{ time: number; states: number }>
	/** 不管走到哪裡都有的限定，和擋住「走不到」的原因。 */
	private readonly limits: readonly Limit[]
	private readonly bounds: readonly Reason[]
	/** 會自己加減的數現在看到多少為止；放大過的留著。 */
	private numbers: Bounds
	/** 一定不會有那一個、沒有問的主體（{@link Excluded}）。 */
	private readonly never: Excluded[] = []
	private readonly lists: readonly string[]

	constructor(private readonly on: Subject, private readonly options: ClaimCheckOptions) {
		const { world, relevant, facts, values } = on
		this.maxTime = options.maxTime ?? MAX_TIME
		this.maxStates = options.maxStates ?? MAX_STATES
		this.lists = [...relevant.nouns.keys()].filter(noun => world.noun(noun)?.type?.type === 'list' && ownerOf(world, noun).kind !== 'none' && values.constant(noun) === undefined).sort()
		this.others = othersMatter(world, { ...relevant, spent: values.spent }, on.claim)
		this.crowd = { kinds: new Set(this.others), placed: false }
		this.mostSubjects = Math.max(MOST_SUBJECTS, options.subjects ?? 0)
		this.until = { time: this.maxTime, states: this.maxStates }
		this.additions = new Map([...additionsOf(world, facts, this.lists), ...this.others.map(kind => [kind, 1] as const)])
		this.partial = partialValues(world, facts, values, this.unread)
		this.asked = this.groups()
		;[this.limits, this.bounds] = this.limitsOf()
		const margin = whole(this.options.margin ?? 0)
		this.numbers = new Map([...values.bounds].map(([key, bound]) => [key, { ...bound, min: plus(bound.min, negated(margin)), max: plus(bound.max, margin) }]))
	}

	/** 沒有地方讀的參數（17 §5.1）：試一個就夠。 */
	private readonly unread = (operation: string, noun: string): boolean => {
		const { world, relevant, facts } = this.on
		const known = this.readParams.get(operation) ?? (() => {
			const parts = facts.parts.find(item => item.operation.id === operation)
			const found = new Set(parts ? givenRead(facts, relevant, parts) : [])
			if (parts) {
				// `fresh` 要和這次的參數不同：同一組名字的會擋住它。值用得完的只看同一組的，照數字處理的看每一個整數。
				const { values } = this.on
				const fresh = parts.outcomes.flatMap(({ outcome }) => (outcome.choices ?? []).filter(choice => choice.fresh).map(choice => choice.noun))
				const blocks = (item: string, param: string): boolean => {
					const [pool, group] = [values.pool(item), values.group(item)]
					if (pool) return pool.has(param)
					return group ? group === values.group(param) || values.clashes(nounPlace(world, param), group) : wordKind(world, world.noun(param)?.type) === 'integer'
				}
				for (const param of parts.params) if (fresh.some(item => blocks(item, param))) found.add(param)
			}
			this.readParams.set(operation, found)
			return found
		})()
		return !known.has(noun) && !identifies(world, noun)
	}
	/** 和主張有關的地方用到、算不出有幾個值的文字（17 §1.1〔共識：D564 (4)〕）；只有沒有地方讀的參數不算。 */
	uncounted(): readonly Reason[] {
		const { world, relevant, facts, values, claim } = this.on
		const used = new Set([...relevant.nouns.keys(), ...relevant.subjects.keys(), ...claimSubjects(claim.claim), ...facts.parts.flatMap(({ outcomes }) => outcomes.flatMap(({ outcome }) => (outcome.choices ?? []).map(choice => choice.noun)))])
		const idle = ({ noun, fields }: Place) => fields.length === 0 && !used.has(noun) && !identifies(world, noun) && facts.parts.every(({ operation, params }) => !params.has(noun) || this.unread(operation.id, noun))
		return values.uncounted.filter(({ place, joined }) => joined || !idle(place)).map(({ place }) => ({ code: 'fresh_not_exhausted', noun: placeKey(place), detail: 'uncounted' }))
	}
	private readonly readParams = new Map<string, ReadonlySet<string>>()

	/** 要各問一次的每一組：主張說的主體的名字和 `for` 的值（17 §2）。 */
	private groups(): readonly Asked[] {
		const { world, relevant, facts, claim, values } = this.on
		const listed = claimSubjects(claim.claim)
		const subjects = [...relevant.claim.subjects].filter(subject => world.noun(subject) !== undefined && !listed.includes(subject)).sort()
		/** 每一個都由 `fresh` 挑出來的主體。 */
		const picked = (noun: string): boolean => {
			const made = facts.parts.flatMap(({ outcomes }) => outcomes.filter(({ outcome }) => outcome.creates !== undefined && lifecycleSubject(world, outcome.creates) === noun))
			return relevant.claim.subjects.has(noun) && made.length > 0 && made.every(({ outcome }) => (outcome.choices ?? []).some(choice => choice.noun === noun && choice.fresh))
		}
		const wordOf = (noun: string, value: unknown) => values.spentKey(world.noun(noun)?.type, value)
		/** 不用走就知道不會有的（17 §1.1、§2）：一定挑不到的名字；值用不完的兩種，或同一組的，不會同名。其他的走完才知道。 */
		const barred = (noun: string): ReadonlySet<unknown> => picked(noun) && !values.pool(noun) ? values.barred(noun) : new Set()
		const twins = (left: string, right: string): boolean => picked(left) && picked(right) && values.pool(left) === values.pool(right)
		const exists = (chosen: ReadonlyMap<string, unknown>, noun: string, value: unknown): boolean => {
			const twin = [...chosen].find(([other, own]) => twins(other, noun) && wordOf(other, own) !== undefined && wordOf(other, own) === wordOf(noun, value))
			if (twin) this.never.push(new Map([twin, [noun, value]]))
			return !twin && !barred(noun).has(value)
		}
		// `for` 列的名詞自己就是主體時，作者要求每一個值都算，照舊都問（§2〔共識：D592〕）。
		for (const noun of subjects) for (const value of barred(noun)) if (values.fits(noun, String(value))) this.never.push(new Map([[noun, value]]))
		let found: readonly ReadonlyMap<string, unknown>[] = [new Map()]
		for (const noun of [...listed, ...subjects]) found = found.flatMap((chosen) => {
			const group = values.group(noun)
			const lacks = identifies(world, noun) ? [] : values.domain(noun).values.filter(value => value === null)
			const own = group && world.noun(noun)?.type?.type !== 'set'
				? [...new Set([...lacks, ...[...values.written(noun), ...group.barred.flatMap(own => own.find(value => ![...chosen.values()].includes(value) && values.fits(noun, value)) ?? [])], ...[...chosen].filter(([other]) => values.group(other) === group).map(([, value]) => value).filter(value => value !== null && values.fits(noun, String(value))), ...group.newAt(noun, FIXED_FROM + chosen.size)])]
				: values.domain(noun).values.filter(value => value !== null || lacks.length > 0)
			return own.filter(value => listed.includes(noun) || exists(chosen, noun, value)).map(value => new Map([...chosen, [noun, value]]))
		})
		return found.map(chosen => ({
			given: new Map([...chosen].filter(([noun]) => listed.includes(noun))),
			names: new Map([...chosen].filter(([noun]) => relevant.claim.subjects.has(noun))),
		}))
	}

	private limitsOf(): readonly [limits: readonly Limit[], bounds: readonly Reason[]] {
		const { world, relevant, facts, values, claim } = this.on
		const limits: Limit[] = []
		const bounds: Reason[] = []
		const some = (noun: string) => !values.tried(noun)
		for (const { operation, params, outcomes } of facts.parts) {
			const given = [...[...params].filter(noun => !this.unread(operation.id, noun) && !values.settled(operation.id, noun)), ...outcomes.flatMap(({ outcome }) => (outcome.choices ?? []).map(choice => choice.noun))]
			for (const noun of new Set(given)) if (some(noun)) {
				limits.push({ kind: 'values', operation: operation.id, noun })
				bounds.push({ code: 'values_not_covered', operation: operation.id, noun })
			}
		}
		for (const noun of claimSubjects(claim.claim)) if (some(noun)) {
			limits.push({ kind: 'values', noun })
			bounds.push({ code: 'values_not_covered', noun, detail: 'for' })
		}
		for (const noun of [...relevant.nouns.keys()].sort()) {
			const data = world.noun(noun)?.data
			if (!data || ownerOf(world, noun).kind === 'none') continue
			if (values.constant(noun) !== undefined) {
				limits.push({ kind: 'setting', noun })
				continue
			}
			if (Object.hasOwn(data, INITIAL_FIELD) && data[OUTSIDE_FIELD] !== 'free') continue
			if (data[OUTSIDE_FIELD] === undefined) {
				limits.push({ kind: 'start', noun })
				bounds.push({ code: 'start_guessed', noun })
			}
			else if (some(noun)) {
				limits.push({ kind: 'values', noun })
				bounds.push({ code: 'values_not_covered', noun })
			}
		}
		const endless = new Set([...facts.parts.flatMap(({ outcomes }) => outcomes.flatMap(({ outcome }) => (outcome.choices ?? []).filter(choice => choice.fresh).map(choice => choice.noun))), ...relevant.subjects.keys()])
		for (const noun of [...endless].sort()) if (textFormat(world, world.noun(noun)?.type)?.supply === 'treatedAsEndless') limits.push({ kind: 'treated_as_endless', noun })
		// 文字的編號可能已經用掉，這裡看不到（D585 (6)(7)）：被和主張無關的操作，或一開始就在、沒有寫起始值的清單。少看到的只會讓路變少，所以不影響「沒有路」的反例。
		const unseen = values.sought.has('text') && (textsSpentUnseen(world, relevant, values.spent.has('text') ? undefined : 'relevant') || this.startUnseen())
		const apart = [...values.apart, ...(unseen ? [...values.soughtPicks].filter(noun => nameKind(world, world.noun(noun)?.type) === 'text') : [])].sort()
		if (apart.length > 0) limits.push({ kind: 'names_apart', nouns: apart })
		if (values.apart.length > 0) bounds.push({ code: 'not_found_in_range', detail: 'names_apart', nouns: values.apart })
		return [limits, bounds]
	}

	/** 有清單的文字（和 enum）識別欄位一開始（或隨時）是哪些值不知道，又沒有另外列成限定。`free` 的隨時可能換成別的，寫了起始值也一樣。 */
	private startUnseen(): boolean {
		const { world, relevant, values } = this.on
		return identitiesOf(world, 'text').some(({ noun }) => {
			const outside = world.noun(noun)?.data[OUTSIDE_FIELD]
			return outside === 'free' || (values.initial(noun) === undefined && (outside !== undefined || !relevant.nouns.has(noun)))
		})
	}

	/** 用名詞指出來、值不照名字處理的主體，試的是哪幾個；`complete` 是全部都放得進來。種類太多、只當成一個不知道的值的（例如期間）放不完。 */
	private namesOf(kind: string): Readonly<{ values: readonly unknown[]; complete: boolean }> | undefined {
		const { world, values } = this.on
		if (world.noun(kind) === undefined || values.group(kind) !== undefined) return undefined
		const { values: names, complete } = values.domain(kind)
		return { values: names.filter(value => value !== null), complete: complete && !names.includes(UNKNOWN_VALUE) }
	}

	private readonly stop = (): string | undefined => cpu() - this.started > this.until.time ? 'cpu' : undefined

	/** 先只放主張說的那一個；有確定的答案就沒有主體個數的限定（17 §5.1「要放幾個主體」）。 */
	answer(): ClaimAnswer {
		if (this.others.length === 0) return this.placed()
		this.until = { time: this.maxTime * ALONE, states: this.maxStates * ALONE }
		const alone = this.placed()
		const open = this.unsure
		const unsure = alone.status === 'holds' && (alone.vacuous === 'unsure' || open.length > 0)
		if (alone.status !== 'undecided' && !unsure) return alone
		this.until = { time: this.maxTime, states: this.maxStates }
		this.crowd = { ...this.crowd, placed: true }
		this.proven = unsure
		const placed = this.placed()
		if (!unsure) return placed
		// 成立已經查出來了，不確定的只有前提：真的放好幾個，看碰不碰得到。
		if (placed.status === 'holds' && placed.vacuous === undefined) return { ...alone, vacuous: undefined }
		if (open.length === 0) return alone
		// 還是有一組的前提沒有確定成立過，而範圍擋下過操作：沒有查完（D586 (3)）。
		return placed.status === 'holds' ? { rows: placed.rows, states: placed.states, status: 'undecided', reasons: open } : placed
	}

	/** 只放一個時，前提只有不知道、而範圍擋下過操作的那幾組的原因。加筆數多半沒有用，先真的放好幾個，看碰不碰得到。 */
	private unsure: readonly Reason[] = []
	/** 每一種只留第一次看到的。 */
	readonly outOfRange = new Map<string, OutOfRange>()

	/**
	 * 只放一個時已經查出成立，不確定的只有前提碰不碰得到。真的放好幾個那一次只回答前提：
	 *
	 * - 說成立時，答的都是只放一個時的結論和限定。所以不用再多放一個找反例。
	 * - 前提是「有沒有碰到」，放 N 個時確定碰得到，再多放一個也照樣碰得到。
	 */
	private proven = false

	/** 先放 N 筆；差幾筆就有答案的，一次把一份清單加一筆再試（17 §5.1「筆數怎麼選」〔共識：D555、D571 (4)、D586〕）。 */
	private placed(): ClaimAnswer {
		const start = (noun: string): number => {
			const initial = this.on.values.initial(noun)
			return Array.isArray(initial) ? initial.length : 0
		}
		const least = new Map(this.lists.map(noun => [noun, start(noun) + Math.max(1, finite(this.additions.get(noun)))]))
		// 再做一次就到得了型別自己的 `maxItems` 時，直接放到那麼多：超出的那一步不合型別，也看得到（D584 (4)）。更大的只列限定（strictness 第 68 列）。
		const kinds: ReadonlyMap<string, number> = new Map(this.crowd.placed ? this.others.map(kind => [kind, this.options.subjects ?? SUBJECTS]) : [])
		const base = new Map([...[...least].map(([noun, least]): readonly [string, number] => {
			const most = Math.max(this.options.rows ?? ROWS, least)
			const type = this.on.world.noun(noun)?.type
			const end = type?.type === 'list' && type.maxItems !== undefined ? Number(type.maxItems) : undefined
			return [noun, end !== undefined && end > most && end <= most + finite(this.additions.get(noun)) ? end : most]
		}), ...kinds])
		const grown = (rows: ReadonlyMap<string, number>, keys: readonly string[]): readonly ReadonlyMap<string, number>[] => {
			const more = (own: readonly string[]) => new Map([...rows].map(([key, most]) => [key, own.includes(key) ? most + 1 : most]))
			const short = keys.filter(key => kinds.has(key) && rows.get(key)! < this.mostSubjects)
			// 主體一起加，清單一次加一份。
			return [...short.length > 0 ? [more(short)] : [], ...keys.filter(key => !kinds.has(key)).map(key => more([key]))]
		}
		const first = this.attempt(base)
		if (first.answer.status !== 'undecided' || first.spent || first.blocked.length === 0) return first.answer
		const seeks = this.on.kind === 'reachability'
		// 走不到時從最少的筆數開始，一次只加其中一份；其他的從這裡往上加。
		// `recoverability` 也可以從最少的開始，但是那樣得到的「成立」會說錯，所以只往上加（D586 (1)）。
		const queue: ReadonlyMap<string, number>[] = seeks ? [new Map([...least, ...kinds])] : [...grown(base, first.blocked)]
		const seen = new Set([keyOf(base)])
		let last = first
		for (let tries = 0; queue.length > 0 && tries < MAX_TRIES; tries++) {
			const rows = queue.shift()!
			if (seen.has(keyOf(rows))) {
				if (seeks) queue.push(...grown(rows, [...kinds.keys(), ...this.lists]))
				continue
			}
			seen.add(keyOf(rows))
			const next = this.attempt(rows)
			if (next.answer.status !== 'undecided') return next.answer
			// 用完預算時，前一次的原因比較有用：差的是哪一份清單。
			if (next.spent) return { ...last.answer, states: this.states } as ClaimAnswer
			last = seeks ? last : next
			queue.push(...grown(rows, next.blocked))
		}
		return { ...last.answer, states: this.states } as ClaimAnswer
	}

	/**
	 * 一種筆數的答案：先走一次，要時再把擋住的限定放大重走。
	 *
	 * 成立、而每一種主體最多幾個還是限定時，再多放一個找一次反例：第三個主體才做得到的事，主張裡多半沒有數字可以看出放得不夠。找不到，或這一次用完預算，就照原本的限定說成立。
	 */
	private attempt(rows: ReadonlyMap<string, number>): Attempt {
		let found = this.widened(rows)
		const few = !this.proven && found.answer.status === 'holds' && this.on.kind !== 'reachability' ? found.answer.limits.flatMap(limit => limit.kind === 'subjects' && limit.most < this.mostSubjects ? [limit.subject] : []) : []
		if (few.length > 0) {
			const next = this.walk(new Map([...rows].map(([key, most]) => [key, few.includes(key) ? most + 1 : most])), this.numbers, { again: [], larger: new Set() })
			if (!next.spent) found = next.answer.status === 'holds' ? { ...found, answer: withLimits(found.answer, next.answer.limits) } : { ...next, blocked: [...new Set([...next.blocked, ...few])] }
		}
		if (found.answer.status === 'holds') found = this.stuck(rows, found.stopped ?? []) ?? found
		return { ...found, answer: { ...found.answer, states: this.states } as ClaimAnswer }
	}

	private widened(rows: ReadonlyMap<string, number>): Attempt {
		const done = ({ answer: { status } }: Walk) => status === 'fails' || (status === 'holds' && this.on.kind === 'reachability')
		let found = this.walk(rows, this.numbers)
		// 型別有上下限的數，走得完就走到底（D584 (2)）。
		while (!done(found) && !found.spent && found.short.length > 0) {
			const wide = this.toType(found.short)
			const next = wide && this.walk(rows, wide)
			if (next && !next.spent) {
				this.numbers = wide
				found = next
				continue
			}
			return found.answer.status === 'holds' ? { answer: { rows, states: 0, status: 'undecided', reasons: [{ code: 'threshold_not_reached', nouns: found.short }] }, blocked: [], spent: next !== undefined } : { ...found, spent: next !== undefined }
		}
		if (done(found) || found.answer.status !== 'holds') return found
		// 擋住翻面的限定放大一次，仍然沒有反例才算數（D584 (1)）。擋住同一步的一起放大，不同步的分開；要放得下那一步做完的樣子。
		const reasons = missedReasons(found.again)
		const open = (spent: boolean): Attempt => ({ answer: { rows, states: 0, status: 'undecided', reasons }, blocked: [...new Set(found.again.flatMap(item => item.by))].filter(key => rows.has(key)), spent })
		const steps = found.again.flatMap(item => item.steps)
		for (const by of togetherOf(steps)) {
			const more = this.enlarged(rows, by, steps)
			if (!more) return open(false)
			const next = this.walk(more.rows, more.bounds, { again: found.again, larger: new Set(by) })
			if (next.spent) return open(true)
			if (next.answer.status !== 'holds') return next
		}
		return found.again.some(item => item.wrong) ? open(false) : found
	}

	/**
	 * `recoverability` 說成立時，把擋住的限定放大一次，找被擋的那一步之後就回不去的反例〔共識：D585 (3)〕。只有找到確定的反例才算數；沒有查完、放不大或用完上限，都照原本的答案和限定。
	 *
	 * 排在多放一個主體之後，不會搶走它的預算。要全部走完才知道回不回得去，所以上限用狀態數；整條主張的 CPU 時間上限照舊也算。
	 */
	private stuck(rows: ReadonlyMap<string, number>, steps: readonly Stopped[]): Attempt | undefined {
		const [by, ...rest] = togetherOf(steps)
		// 確定的反例不能有任何限定（17 §5.3）。有兩組以上時，放大一組，另一組照樣會擋，一定找不到；只被主體個數擋住的，{@link attempt} 已經再多放一個。
		if (this.proven || !by || rest.length > 0 || this.bounds.length > 0 || by.every(key => this.others.includes(key))) return undefined
		const more = this.enlarged(rows, by, steps)
		if (!more) return undefined
		const next = this.walk(more.rows, more.bounds, { again: [], larger: new Set(by), states: MAX_BACK_STATES })
		return next.answer.status === 'fails' ? next : undefined
	}

	/** `by` 這幾個限定一起放大，放得下只被它們擋住的那幾步做完的樣子；放不大時是 undefined。 */
	private enlarged(rows: ReadonlyMap<string, number>, by: readonly string[], steps: readonly Stopped[]): Larger | undefined {
		const within = steps.filter(step => [...step.keys()].every(key => by.includes(key)))
		return by.reduce<Larger | undefined>((more, key) => more && this.larger(more, key, within), { rows, bounds: this.numbers })
	}

	/** 這幾個數改成看到型別自己的上下限；格子比狀態的上限還多時一定走不完，是 undefined。 */
	private toType(keys: readonly string[]): Bounds | undefined {
		const wide = new Map(this.numbers)
		for (const key of keys) {
			const own = wide.get(key)!
			const min = own.type.min && order(own.type.min, own.min) < 0 ? own.type.min : own.min
			const max = own.type.max && order(own.type.max, own.max) > 0 ? own.type.max : own.max
			if (order(over(plus(max, negated(min)), stepOf(own.place.type as NumericType)), whole(this.maxStates)) > 0) return undefined
			wide.set(key, { ...own, min, max })
		}
		return wide
	}

	/** 一個限定放大一次操作最多會加減的量，而且放得下 `steps` 做完的樣子（直接設成別的值的可能差更多）；看不出會加多少時是 undefined。 */
	private larger({ rows, bounds }: Larger, key: string, steps: readonly Stopped[]): Larger | undefined {
		const reached = steps.flatMap(step => step.get(key) ?? [])
		const most = rows.get(key)
		if (most !== undefined) {
			const by = this.additions.get(key) ?? Number.POSITIVE_INFINITY
			return Number.isFinite(by) ? { rows: new Map([...rows, [key, Math.max(most + Math.max(1, by), ...new Set(reached.map(length => Number(length.top))))]]), bounds } : undefined
		}
		const own = bounds.get(key)
		return own?.up && own.down ? { rows, bounds: new Map([...bounds, [key, { ...own, min: smallest([...reached, plus(own.min, negated(own.down))])!, max: largest([...reached, plus(own.max, own.up)])! }]]) } : undefined
	}

	private systemFor(asked: Asked, rows: ReadonlyMap<string, number>, bounds: Bounds, stepper: ReturnType<typeof createStepper>, observer?: Parameters<typeof stateSystem>[0]['observer']): System {
		const { world, relevant, evaluator, conditions, values } = this.on
		return stateSystem({
			world, relevant, values, stepper, evaluator, conditions, crowd: this.crowd, rows, bounds, asked, unread: this.unread, maxStarts: MAX_STARTS,
			...(claimConditions(this.on.claim.claim).includes('assume') ? { assume: (moment) => {
				const at = { moment, given: asked.given }
				const truth = conditions.truth('assume', at, undefined)
				return truth === 'unknown' ? conditions.reasons('assume', at, undefined) : truth
			} } : {}),
			...(observer ? { observer } : {}),
		})
	}

	/**
	 * 先淺後深：每一組都先走一點，有一組找得到反例就不用再查。規格裡寫出來的值很多時，`for` 有很多組、每一組都有很多個「挑過哪幾個」；一組一組走到底，會在輪到有反例的那一組之前就用完預算。
	 */
	private shallow(rows: ReadonlyMap<string, number>, bounds: Bounds, stepper: ReturnType<typeof createStepper>): ClaimAnswer | undefined {
		const { kind } = this.on
		if (this.asked.length < 2 || (kind !== 'invariant' && kind !== 'absence')) return undefined
		for (const asked of this.asked) {
			const single = this.systemFor(asked, rows, bounds, stepper)
			if (single.starts === 0) continue
			const result = checkTransitions(createTransitionGraph(single.system, { maxStates: Math.max(1, Math.min(SHALLOW, this.until.states - this.states)), stop: this.stop }), claimFor(this.on, single, asked), { limits: this.bounds.map(reasonText) })
			if (result.status !== 'fails') continue
			this.states += result.states
			return this.settled(single, asked, result)
		}
		return undefined
	}

	/** 走一次。`counter` 是放大之後只找反例：碰不碰得到門檻、值試得夠不夠，前一次已經看過；只再看那幾個比較會不會還是翻不過去。 */
	private walk(rows: ReadonlyMap<string, number>, bounds: Bounds, counter?: Counter): Walk {
		const { world, relevant, facts, evaluator, values, kind } = this.on
		const stepper = createStepper(world, { nouns: new Set(relevant.nouns.keys()), evaluator })
		const coverage = coverageOf(world, facts, values, this.partial, evaluator)
		const missed: Missed[] = []
		/** 多放幾筆也沒有用的。 */
		const hopeless = new Set<Missed>()
		/** 被同樣幾個限定擋住的步，只留做完最少和最多各是多少。 */
		const stopped = new Map<string, Stopped>()
		const capped = new Map<string, 'min' | 'max' | 'both'>()
		const most = counter?.states === undefined ? this.until.states : Math.min(this.until.states, this.states + counter.states)
		const found: Readonly<{ asked: Asked; single: System; result: TransitionResult<State, Label> }>[] = []
		/** 主張說的主體在這一組從來沒有都存在過；`open` 是靠編號不會重複才這樣的。 */
		const absent: Readonly<{ asked: Asked; single: System; result: Extract<TransitionResult<State, Label>, { status: 'fails' }>; open: Undecided | undefined }>[] = []
		const excluded: Excluded[] = [...this.never]
		const seen = new Set<string>()
		const visited = new Map<string, Readonly<{ state: State; asked: Asked }>>()
		const wrap = (status: ClaimAnswer): ClaimAnswer => ({ ...status, rows, states: this.states })
		const short = () => [...capped].filter(([key, side]) => {
			const { min, max, type } = bounds.get(key)!
			return (side !== 'max' && type.min !== undefined && order(type.min, min) < 0) || (side !== 'min' && type.max !== undefined && order(type.max, max) > 0)
		}).map(([key]) => key).sort()
		const ended = (attempt: Attempt, again: readonly Missed[] = []): Walk => ({ ...attempt, short: short(), again, stopped: [...stopped.values()] })
		const spent = (detail: string): Walk => ended({ answer: wrap({ rows, states: 0, status: 'undecided', reasons: [{ code: 'budget', detail }] }), blocked: [], spent: true })
		const refuted = (item: Readonly<{ asked: Asked; single: System; result: TransitionResult<State, Label> }>): Walk => {
			const lost = this.lostByOthers(item, rows, bounds, stepper, most)
			if (typeof lost === 'string') return spent(lost)
			return ended({ answer: wrap(lost.length > 0 ? { rows, states: 0, status: 'undecided', reasons: lost } : this.settled(item.single, item.asked, item.result)), blocked: [], spent: false })
		}
		// 沒有操作建立的一開始就全部都在：除非值全部放進來了，永遠還有沒放進來的。
		const endless = this.crowd.placed ? this.others.filter(kind => creatorsOf(world, kind).length === 0 && !(this.namesOf(kind)?.complete === true && this.namesOf(kind)!.values.length <= rows.get(kind)!)) : []
		const unsure: Reason[] = []
		let assumed = false
		const quick = counter ? undefined : this.shallow(rows, bounds, stepper)
		if (quick) return ended({ answer: wrap(quick), blocked: [], spent: false })
		for (const asked of this.asked) {
			const spentAll = kind === 'reachability' || counter ? undefined : exhaustionOf(world, facts, relevant, values, rows, this.crowd, endless, (state, noun) => single.exhausted(state, noun))
			const thresholds = kind === 'reachability' ? undefined : thresholdsOf(world, facts, relevant, values, evaluator, rows, bounds, this.additions, this.crowd)
			const view = (state: State): View => ({ moment: single.momentOf(state), given: asked.given })
			const single = this.systemFor(asked, rows, bounds, stepper, {
				happened: (what, label) => {
					seen.add(whatKey(what))
					if (label?.kind === 'call' && label.outcome !== undefined) coverage.called(label.operation, label.outcome, new Map([...label.params, ...label.picked]))
				},
				capped: (key, side) => void capped.set(key, capped.has(key) && capped.get(key) !== side ? 'both' : side),
				expanded: (state, key, moves) => {
					thresholds?.watch(state, key, moves, view)
					spentAll?.watch(state, key, moves)
					beyond.watch(state, key, moves)
					premises.watch(state, key, moves)
					stops ||= mayStop(state) || moves.blocked.some(({ after }) => mayStop(after))
					if (kind === 'recoverability' && !counter) for (const { reached } of moves.blocked) {
						const by = JSON.stringify([...reached.keys()].sort())
						const known = stopped.get(by)
						stopped.set(by, new Map([...reached].map(([key, found]) => {
							const all = [...known?.get(key) ?? [], ...found]
							return [key, all.length === 0 ? [] : [smallest(all)!, largest(all)!]]
						})))
					}
					if (kind === 'reachability' || counter) return
					for (const moment of single.moments(state)) coverage.watch({ moment, given: asked.given })
					visited.set(`${this.asked.indexOf(asked)}/${key}`, { state, asked })
				},
			})
			if (single.starts === 0) continue
			assumed = true
			const graph = createTransitionGraph(single.system, { maxStates: Math.max(1, most - this.states), stop: this.stop })
			const own = claimFor(this.on, single, asked)
			const mayStop = (state: State) => own.kind === 'absence' && own.until !== undefined && own.applies?.(state) !== false && own.until(state) !== false
			/** `until` 在哪一個走到的時刻可能成立過，或被擋的一步做完就可能成立（差一步就翻面，D571 (3)）；不分那時有沒有在看，只會多看門檻。 */
			let stops = false
			const beyond = beyondOf(own)
			const premises = premisesOf(own, state => thresholds?.fixedIn(state) ?? [])
			// 「走不到」靠不同的編號之間不會重複時是沒有查完（D559）；只是主張說的那一個不會有時，排除它、列限定（D592），所以分開看。
			const apart = this.bounds.filter(reason => kind === 'reachability' && reason.detail === 'names_apart')
			let result = checkTransitions(graph, own, { limits: [...this.bounds.filter(reason => !apart.includes(reason)), ...endless.map((kind): Reason => ({ code: 'not_found_in_range', detail: 'subjects', nouns: [kind] }))].map(reasonText) })
			this.states += result.states
			this.noteOutside(single, asked, result)
			if (result.status === 'fails' && kind === 'reachability' && !single.overflow) {
				const open = undecidedFrom(result, apart)
				if (result.vacuous === 'subject') {
					absent.push({ asked, single, result, open })
					continue
				}
				result = open ?? result
			}
			else if (result.status === 'undecided') result = { ...result, reasons: [...new Set([...result.reasons, ...apart.map(reasonText)])].sort() }
			found.push({ asked, single, result })
			if (result.status === 'fails' && !(single.overflow && kind === 'reachability')) {
				// 有一組確定不成立，整條就不成立；「沒有路」的還要看別的主體。
				return refuted({ asked, single, result })
			}
			if (result.status === 'undecided' && result.exhausted !== undefined) return spent(result.exhausted)
			if (single.overflow && !(kind === 'reachability' && result.status === 'holds')) return spent('starts')
			if (thresholds && result.status === 'holds') {
				const starts = [...single.system.starts].map(({ state }) => ({ key: single.system.key(state), group: thresholds.groupOf(state) }))
				for (const item of spentAll?.missed(starts) ?? []) {
					missed.push(item)
					if (item.hopeless) hopeless.add(item)
				}
				missed.push(...counter ? thresholds.stuck(starts, counter.again, counter.larger) : thresholds.missed(starts, stops))
				// 被擋的一步做完就不成立：放大看得到那一步，附得出走法；放不大或重走時才看到的，是沒有查完。
				for (const step of beyond.found(starts.map(item => item.key))) {
					const by = [...step.by].sort()
					missed.push({ reason: { code: 'threshold_not_reached', nouns: by }, by, again: !counter, wrong: true, steps: [step.reached], doubts: step.doubts })
				}
				// `when`、`after` 有一組一次都沒有確定成立，而範圍擋下過操作：確定成立的時刻可能就在範圍外面，不說成立；只有不知道的也算（D586 (3)、D587 (9)）。
				if (!counter) for (const { by, unsure: only } of premises.missed([...single.system.starts].filter(({ doubts }) => doubts === undefined).map(({ state }) => single.system.key(state)))) {
					const reason: Reason = { code: 'threshold_not_reached', nouns: by, detail: kind === 'recoverability' ? 'when' : 'after' }
					// 還可以真的放好幾個時，由 {@link answer} 決定。
					if (only && this.others.length > 0 && !this.crowd.placed) unsure.push(reason)
					else missed.push({ reason, by, again: false, steps: [] })
				}
			}
		}
		if (!assumed) return ended({ answer: wrap({ rows, states: 0, status: 'undecided', reasons: [{ code: 'assume_never_holds' }] }), blocked: [], spent: false })

		// 一組主體在每一種走法上都不會都有時不問（D592）；`for` 的每一個值都一樣才算。同一組 `for` 的值底下一組都沒有時照 D570 (8)。
		const namesOf = ({ asked }: Readonly<{ asked: Asked }>): string => textOf([...asked.names])
		const givenOf = ({ asked }: Readonly<{ asked: Asked }>): string => textOf([...asked.given])
		const here = new Set(found.map(namesOf))
		const besides = new Set(found.map(givenOf))
		for (const item of absent) {
			const others = besides.has(givenOf(item)) && !here.has(namesOf(item))
			if (others && (this.others.length === 0 || this.crowd.placed)) excluded.push(item.asked.names)
			else if (others) found.push({ ...item, result: undecidedFrom(item.result, [{ code: 'not_found_in_range', detail: 'subjects', nouns: [...this.others] }])! })
			else if (item.open) found.push({ ...item, result: item.open })
			else return refuted(item)
		}
		const open = found.filter(item => item.result.status === 'undecided')
		const omitted = found.flatMap(item => item.result.omitted.map(reasonOf))
		const lists = (reasons: readonly Reason[]) => [...new Set(reasons.flatMap(reason => reason.nouns ?? []))].filter(noun => rows.has(noun)).sort()
		if (open.length > 0) {
			const reasons = distinctReasons(open.flatMap(({ single, result }) => this.reasonsOf(single, result)))
			const [first] = open
			const possible = first!.result.status === 'undecided' && first!.result.possible ? shown(first!.result.possible.trace, first!.asked) : undefined
			// 加筆數只對「範圍裡找不到」有用。
			const ranged = reasons.some(reason => reason.code === 'not_found_in_range' || reason.code === 'threshold_not_reached')
			return ended({ answer: wrap({ rows, states: 0, status: 'undecided', reasons, possible }), blocked: ranged ? lists(omitted) : [], spent: false })
		}
		if (counter && missed.length > 0) return ended({ answer: wrap({ rows, states: 0, status: 'undecided', reasons: missedReasons(missed) }), blocked: lists(missed.map(item => item.reason)), spent: false })
		if (kind !== 'reachability' && !counter) {
			this.unsure = distinctReasons(unsure)
			const covered = coverage.missed(() => this.stop() !== undefined, (operation, outcome, given) => (this.selectable(bounds, coverage, visited, new Map([[whatKey({ operation, outcome }), { code: 'threshold_not_reached', operation, outcome }]]), rows, { operation, given })?.length ?? 1) > 0)
			const chosen = this.neverChosen(bounds, coverage, visited, seen, rows)
			if (chosen === undefined) return spent('cpu')
			// 只剩要放大重走的，由 {@link attempt} 決定；有別的原因時一起列。
			const again = missed.every(item => item.again)
			// 只試了幾個名字，而且不比個數多：建立或動到下一個的那一步根本沒有出現，看不到個數不夠。
			const tooFew = this.crowd.placed ? this.others.filter((kind) => {
				const names = this.namesOf(kind)
				return names !== undefined && !names.complete && names.values.length <= rows.get(kind)!
			}).map((noun): Reason => ({ code: 'subjects_too_few', noun })) : []
			const reasons = distinctReasons([...again ? [] : missedReasons(missed), ...covered, ...chosen, ...tooFew])
			if (reasons.length > 0) return ended({ answer: wrap({ rows, states: 0, status: 'undecided', reasons }), blocked: tooFew.length + covered.length + chosen.length > 0 ? [] : lists(missed.filter(item => !hopeless.has(item)).map(item => item.reason)), spent: false })
		}
		const limits: Limit[] = [...this.limits, ...[...new Set([...lists(omitted), ...endless])].map((key): Limit => this.others.includes(key) ? { kind: 'subjects', subject: key, most: rows.get(key)! } : { kind: 'rows', noun: key, most: rows.get(key)! }), ...[...new Set(omitted.flatMap(reason => reason.nouns ?? []))].filter(noun => !rows.has(noun)).sort().map((place): Limit => ({ kind: 'number', place }))]
		const vacuous = kind === 'reachability' ? undefined : together(found.map(({ result }) => result.status === 'holds' ? result.vacuous : undefined))
		if (kind !== 'reachability' && vacuous !== 'subject') {
			const empty = found.filter(({ result }) => result.status === 'holds' && result.vacuous === 'subject')
			const rest = found.filter(item => !empty.includes(item))
			for (const item of empty) if (!rest.some(other => namesOf(other) === namesOf(item)) && rest.some(other => givenOf(other) === givenOf(item))) excluded.push(item.asked.names)
		}
		const answers = found.map(({ single, asked, result }) => this.settled(single, asked, result))
		const wrong = answers.find(answer => answer.status === 'undecided')
		if (wrong) return ended({ answer: wrap(wrong), blocked: [], spent: false })
		const [answer] = answers
		return ended({ answer: wrap({ rows, states: 0, status: 'holds', limits, vacuous, ...excluded.length > 0 ? { excluded: [...new Map(excluded.map(names => [textOf([...names]), names])).values()] } : {}, trace: answer?.status === 'holds' ? answer.trace : undefined }), blocked: [], spent: false }, missed)
	}

	/** 確定的答案：附走法的先重放一次，對不上就不輸出（17 §5.3）。 */
	private settled(single: System, asked: Asked, result: Exclude<TransitionResult<State, Label>, { status: 'undecided' }> | TransitionResult<State, Label>): ClaimAnswer {
		const base: Walked = { rows: new Map(), states: 0 }
		if (result.status === 'undecided') return { ...base, status: 'undecided', reasons: this.reasonsOf(single, result) }
		const trace = result.trace && this.replay(single, asked, result.trace)
		if (result.trace && !trace) return { ...base, status: 'undecided', reasons: [{ code: 'replay_mismatch' }] }
		return result.status === 'fails' ? { ...base, status: 'fails', trace, vacuous: result.vacuous, ...!trace && asked.given.size > 0 ? { asked } : {} } : { ...base, status: 'holds', limits: [], trace }
	}

	/**
	 * 「走不到」「回不去」靠沒有別的事會發生。主張說的那種主體沒有另外放別的進來時，別的也會做同樣的事：叫任何一個名字的走得到「不知道會變成什麼」的一步，別的那一個就走得到，
	 * 那之後主張說的那一個也不知道了（17 §5.1「要放幾個主體」、§1.5），所以不是確定的反例。另外放了別的時，走的時候就看得到。看不完時是哪一個預算。
	 */
	private lostByOthers({ asked, single: main, result: { losses } }: Readonly<{ asked: Asked; single: System; result: TransitionResult<State, Label> }>, rows: ReadonlyMap<string, number>, bounds: Bounds, stepper: ReturnType<typeof createStepper>, most: number): readonly Reason[] | string {
		const { world, relevant, kind } = this.on
		const alone = [...relevant.claim.subjects].filter(subject => !this.others.includes(subject))
		if ((kind !== 'reachability' && kind !== 'recoverability') || alone.length === 0) return []
		const ofOthers = (found: typeof losses): readonly Reason[] => distinctReasons(found.flatMap(({ doubts, trace }) => {
			const label = trace.steps.at(-1)?.label
			const touched = label?.kind === 'call' ? operationTouches(world, label.operation).subjects
				: label?.kind === 'event' ? environmentTouches(world, relevant.environment.find(item => item.lifecycle === label.lifecycle && item.event === label.event)!).subjects : new Set<string>()
			return alone.some(subject => touched.has(subject)) ? doubts.map(reasonOf).map((reason): Reason => ({ ...reason, detail: reason.detail ?? OTHER_SUBJECT })) : []
		}))
		const own = ofOthers(losses)
		if (own.length > 0) return own
		if (main.overflow) return 'starts'
		// 這一組是全部走完才說沒有路的；叫別的名字的另外走完。`for` 的值不影響做不做得到。
		const named = new Map(this.asked.map(item => [textOf([...item.names]), item]))
		named.delete(textOf([...asked.names]))
		for (const other of named.values()) {
			const single = this.systemFor(other, rows, bounds, stepper)
			const result = checkTransitions(createTransitionGraph(single.system, { maxStates: Math.max(1, most - this.states), stop: this.stop }), { kind: 'invariant', applies: single.here, assert: () => true })
			this.states += result.states
			const found = ofOthers(result.losses)
			if (found.length > 0) return found
			if (single.overflow) return 'starts'
			if (result.status === 'undecided' && result.exhausted !== undefined) return result.exhausted
			// 範圍外的那一步也可能走到不知道。
			if (result.omitted.length > 0) return distinctReasons(result.omitted.map(reasonOf))
		}
		return []
	}

	/** 記下確定走得到的不合型別（17 §5.4）：附得出走法、重放對得上才算。 */
	private noteOutside(single: System, asked: Asked, { losses }: TransitionResult<State, Label>): void {
		for (const { doubts, reached, trace } of losses) {
			const reasons = doubts.map(reasonOf)
			if (reached !== 'certainly' || reasons.some(reason => reason.code !== 'value_out_of_type')) continue
			const found = reasons.flatMap(({ operation, outcome, noun }) => operation === undefined || outcome === undefined || noun === undefined ? [] : [{ operation, outcome, noun }]).filter(item => !this.outOfRange.has(textOf([item.operation, item.outcome, item.noun])))
			const shownTrace = found.length > 0 ? this.replay(single, asked, trace, true) : undefined
			if (shownTrace) for (const item of found) this.outOfRange.set(textOf([item.operation, item.outcome, item.noun]), { ...item, trace: shownTrace })
		}
	}

	/** 每一步用真的名字再呼叫一次：名字不互換、清單不排，消失過的名字換成全新的。`outside` 是最後一步要確定不合型別的，不是主張的答案。 */
	private replay(single: System, asked: Asked, trace: TransitionTrace<State, Label>, outside = false): Trace | undefined {
		const { world, relevant, evaluator, conditions, values, kind } = this.on
		const plain = stateSystem({ world, relevant, values, evaluator, conditions, crowd: this.crowd, asked, unread: this.unread, rows: new Map(), bounds: new Map(), stepper: createStepper(world, { nouns: new Set(relevant.nouns.keys()) }), plain: true, maxStarts: 0 })
		const key = (state: State) => {
			const { exists, nouns, picked, others } = normalise(world, values, state)
			return single.system.key({ ...state, exists, nouns, picked, others })
		}
		const used = new Map(values.groups.flatMap(group => group.kinds.map(kind => [kind, FIXED_FROM / 2])))
		/** 走法裡現在的名字 → 重放的名字。 */
		let names: Renaming = new Map()
		const real = (noun: string, value: unknown): unknown => {
			mapNames(values, noun, value, (key, { kind, index }) => {
				if (names.has(key) || index >= FIXED_FROM / 2) return undefined
				const next = used.get(kind)!
				used.set(kind, next + 1)
				names = new Map([...names, [key, kind.generic(next)]])
				return undefined
			})
			return rename(values, noun, value, names)
		}
		const start = trace.start.state
		let state: State = start
		let from: State = start
		// 起點的名字照舊；之後新出現的才換。
		names = namesIn(values, start)
		const steps: { label: Label; state?: State }[] = []
		const moments: State[] = [start]
		for (const step of trace.steps) {
			if (step.lost ? !outside : step.doubts) return undefined
			const { label } = step
			const who = 'who' in label && label.who ? { who: mapValues(label.who, real) } : {}
			const own: Label = label.kind === 'call' ? { ...label, ...who, params: mapValues(label.params, real), picked: mapValues(label.picked, real) } : label.kind === 'free' ? { ...label, value: real(label.noun, label.value) } : { ...label, ...who }
			if (step.lost) return plain.outside(state, own) ? { start, steps: [...steps, { label: own }], asked } : undefined
			const wanted = single.system.key(step.state)
			const found = plain.apply(state, own).filter(item => (item.step === undefined || item.step.doubts.length === 0) && key(item.to) === wanted)
			// 這一步的名字怎麼換的，照走的時候再做一次；兩個一樣的主體做同一件事時，要對到同一個。
			const matched = label.kind === 'idle' ? found.map(item => ({ to: item.to, names })) : single.apply(from, label).filter(item => single.system.key(item.to) === wanted).flatMap((renamed) => {
				const now = new Map([...names].flatMap(([old, name]) => {
					const own = renamed.names.get(old)
					return own === undefined ? [] : [[sameGroup(old, own), name] as const]
				}))
				const real = contentOf(world, values, step.state, now)
				return found.filter(item => contentOf(world, values, item.to, new Map()) === real).map(item => ({ to: item.to, names: now }))
			})
			const [next] = matched
			if (!next) return undefined
			names = next.names
			from = step.state
			state = next.to
			steps.push({ label: own, state })
			moments.push(state)
		}
		if (outside) return undefined
		const truth = (field: ClaimCondition, at: number, happened = true) => conditions.truth(field, { moment: plain.momentOf(moments[at]!), given: asked.given }, happened ? moments[at]!.happened : undefined)
		const last = moments.length - 1
		const since = trace.watchedFrom ?? last
		const right = kind === 'invariant' ? truth('assert', last) === false
			: kind === 'reachability' ? truth('assert', last) === true
				: kind === 'recoverability' ? !claimConditions(this.on.claim.claim).includes('when') || truth('when', last) === true
					: truth('after', since) === true && (since === last ? truth('never', last, false) === true : truth('never', last) === true && (!claimConditions(this.on.claim.claim).includes('until') || Array.from({ length: last - since }, (_, index) => truth('until', since + 1 + index)).every(value => value === false)))
		return right && plain.here(moments[last]!) ? { start, steps, watchedFrom: trace.watchedFrom, asked } : undefined
	}

	/** 只試了幾個值，卻一次都沒有選到、可能選得到的結果，和可能發生的環境事件（17 §5.1「還要看整個結果」〔共識：D566 (5)〕）；時間不夠時是 undefined。 */
	private neverChosen(bounds: Bounds, coverage: Coverage, visited: ReadonlyMap<string, Readonly<{ state: State; asked: Asked }>>, seen: ReadonlySet<string>, rows: ReadonlyMap<string, number>): readonly Reason[] | undefined {
		const { relevant, facts } = this.on
		const wanted = new Map<string, Reason>()
		for (const { operation, outcomes } of facts.parts) for (const { outcome } of outcomes) {
			const matters = outcome.kind !== 'failure' || outcome.changes.length > 0 || (outcome.events ?? []).length > 0 || outcome.creates !== undefined
			const what = { operation: operation.id, outcome: outcome.id }
			if (matters && !seen.has(whatKey(what))) wanted.set(whatKey(what), { code: 'threshold_not_reached', ...what })
		}
		for (const { lifecycle, event } of relevant.environment) if (!seen.has(whatKey({ lifecycle, event }))) wanted.set(whatKey({ lifecycle, event }), { code: 'threshold_not_reached', lifecycle, event })
		return this.selectable(bounds, coverage, visited, wanted, rows)
	}

	/** `wanted` 裡的結果和環境事件，走過的時刻裡哪幾個可能選到：只試了幾個值的都當成不知道，`known` 這個操作固定成某個值的除外。時間不夠時是 undefined。 */
	private selectable(bounds: Bounds, coverage: Coverage, visited: ReadonlyMap<string, Readonly<{ state: State; asked: Asked }>>, wanted: ReadonlyMap<string, Reason>, rows: ReadonlyMap<string, number>, known?: Readonly<{ operation: string; given: ReadonlyMap<string, unknown> }>): readonly Reason[] | undefined {
		const { world, relevant, facts, conditions, values } = this.on
		if (wanted.size === 0 || visited.size === 0) return []
		const masked = coverage.masked(known && { operation: known.operation, nouns: new Set(known.given.keys()) })
		const parts = facts.parts.filter(({ operation, outcomes }) => outcomes.some(({ outcome }) => wanted.has(whatKey({ operation: operation.id, outcome: outcome.id }))))
		const environment = relevant.environment.filter(item => wanted.has(whatKey(item)))
		const narrowed: Relevant = { ...relevant, operations: new Map(parts.map(({ operation }) => [operation.id, relevant.operations.get(operation.id)!])), environment }
		// 選不選得到只看條件、限制和事件讀到的；其他部分相同的狀態不用再看。
		const reads = [...parts.flatMap(part => [...part.conditions.map(item => item.reads), ...part.outcomes.flatMap(outcome => outcome.limits.map(limit => limit.reads))]), ...environment.map(item => item.reads)]
		const nouns = new Set([...reads.flatMap(item => [...item.nouns]), ...parts.flatMap(part => [...part.lists])])
		const found = new Map<string, Reason>()
		const systems = new Map(this.asked.map(asked => [asked, stateSystem({
			world, relevant: narrowed, values, conditions, crowd: this.crowd, rows, bounds, asked, unread: this.unread, evaluator: masked, stepper: createStepper(world, { nouns: new Set(relevant.nouns.keys()), evaluator: masked }), maxStarts: 0,
			given: (operation, noun) => known?.operation === operation && known.given.has(noun) ? { values: [known.given.get(noun)], complete: true } : this.partial.given({ given: new Set([noun]), operation, at: {} }, noun) ? { values: [UNKNOWN_VALUE], complete: true } : undefined,
			observer: { happened: (what) => {
				const reason = wanted.get(whatKey(what))
				if (reason) found.set(whatKey(what), reason)
			} },
		})]))
		const looked = new Set<string>()
		for (const { state, asked } of visited.values()) {
			if (found.size === wanted.size) break
			const system = systems.get(asked)!.system
			const key = `${this.asked.indexOf(asked)}/${system.key({ ...state, happened: undefined, nouns: new Map([...state.nouns].filter(([noun]) => nouns.has(noun))) })}`
			if (looked.has(key)) continue
			looked.add(key)
			if (this.stop() !== undefined) return undefined
			system.next({ ...state, happened: undefined })
		}
		return [...found.values()]
	}

	/** 走的時候的原因，換成作者改得了的那一個（17 §5.6「用哪一個」）。 */
	private reasonsOf(single: System, result: TransitionResult<State, Label>): readonly Reason[] {
		if (result.status !== 'undecided') return []
		const queue = result.reasons.map(reasonOf)
		const found: Reason[] = []
		const seen = new Set<string>()
		// 主張說的主體從來沒有建立過，而有操作被擋下來：差的是被擋的那一步（D570 (8)）。
		const blocked = this.on.kind !== 'reachability' && this.on.kind !== 'recoverability'
		for (let reason = queue.shift(); reason; reason = queue.shift()) {
			const text = reasonText(reason)
			if (seen.has(text)) continue
			seen.add(text)
			if (reason.code === 'not_found_in_range' && (reason.operation !== undefined || reason.event !== undefined) && blocked) found.push({ ...reason, code: 'threshold_not_reached' })
			else if (reason.code !== 'value_unknown' || !reason.nouns) found.push(reason)
			else {
				const known = reason.nouns.filter(noun => single.origins.has(noun))
				queue.push(...known.flatMap(noun => single.origins.get(noun)!))
				const { nouns, ...rest } = reason
				const left = nouns.filter(noun => !known.includes(noun))
				if (left.length > 0) found.push({ ...rest, nouns: left })
				else if (reason.lifecycles) found.push(rest)
			}
		}
		return distinctReasons(found)
	}
}

/** 主張的條件，換成一個狀態的函式。 */
function claimFor({ world, facts, evaluator, kind, claim, conditions }: Subject, single: System, asked: Asked): TransitionClaim<State> {
	const operators = unsolved(world, facts, evaluator)
	const written = new Set(claimConditions(claim.claim))
	const anyway = (['assert', 'when', 'after'] as const).filter(field => written.has(field))
	/** 主體還不存在，也要看說不出是對誰做的那一次（D570 (6)）。 */
	const applies = (state: State) => single.here(state) || anyway.some(field => conditions.unclear(field, state.happened))
	const at = (field: ClaimCondition, still = false) => (state: State): TransitionTruth => {
		const happened = still ? undefined : state.happened
		const view: View = { moment: single.momentOf(state), given: asked.given }
		const because = (reasons: readonly Reason[]): TransitionTruth => {
			const [first, ...rest] = [...new Set((reasons.length > 0 ? reasons : [{ code: 'value_unknown' as const }]).map(reasonText))].sort()
			return { unknown: [first!, ...rest] as TransitionReasons }
		}
		// 還不存在時，整個條件不知道：不看別的部分算出來是什麼。
		if (!single.here(state)) return because(conditions.unclear(field, state.happened) ? conditions.reasons(field, view, state.happened).filter(reason => reason.code === 'subject_unclear') : anyway.flatMap(other => conditions.reasons(other, view, state.happened)).filter(reason => reason.code === 'subject_unclear'))
		const truth = conditions.truth(field, view, happened)
		if (truth !== 'unknown') return truth
		return because(conditions.reasons(field, view, happened).flatMap((reason): readonly Reason[] => {
			if (reason.code !== 'value_unknown' || reason.nouns || reason.lifecycles || reason.operation !== undefined) return [reason]
			const found = operators(field, view)
			return found.length > 0 ? found.map(comparison => ({ ...reason, comparison })) : [{ ...reason, detail: field }]
		}))
	}
	switch (kind) {
		case 'absence': return { kind, applies, after: at('after'), never: at('never'), neverAtStart: at('never', true), ...(written.has('until') ? { until: at('until') } : {}) }
		case 'recoverability': return { kind, applies, assert: at('assert'), ...(written.has('when') ? { when: at('when') } : {}) }
		default: return { kind, applies, assert: at('assert') }
	}
}

/** 一個結果最多讓清單多幾筆；整份換成別的清單時看不出來，沒有這一項。 */
function additionsOf(world: ExpressionWorld, facts: Facts, lists: readonly string[]): ReadonlyMap<string, number> {
	const found = new Map(lists.map(noun => [noun, 0]))
	for (const { outcomes } of facts.parts) for (const { outcome, given, changes } of outcomes) for (const noun of lists) {
		let own = 0
		for (const { entry } of changes.get(noun) ?? []) {
			const change = listChange(entry)
			if (change && wholeFormula(entry) === undefined) own += change.add.length
			// 只從自己挑幾筆留下來的不會變多。
			else if (readPlaces(world, facts, entry, undefined, { given, operation: outcome.id, at: {} }).some(place => place.noun !== noun && world.noun(place.noun)?.type?.type === 'list')) own = Number.POSITIVE_INFINITY
		}
		found.set(noun, Math.max(found.get(noun)!, own))
	}
	return found
}

/** 和主張有關的規格的每一個資源和元素。 */
function involved(relevant: Relevant, { parts }: Facts, rule: string): ReadonlySet<string> {
	const reads = [relevant.claim.reads, ...relevant.environment.map(event => event.reads), ...parts.flatMap(part => [...part.conditions.map(item => item.reads), ...part.outcomes.flatMap(outcome => [...outcome.limits.map(limit => limit.reads), ...[...outcome.changes].flatMap(([noun, effects]) => relevant.nouns.has(noun) ? effects.map(effect => effect.reads) : [])])])]
	return new Set([
		rule, ...relevant.nouns.keys(), ...relevant.lifecycles.keys(), ...relevant.operations.keys(), ...relevant.subjects.keys(),
		...parts.flatMap(part => [...part.conditions.map(item => item.rule), ...part.outcomes.flatMap(outcome => [...outcome.limits.map(limit => limit.rule), ...[...outcome.changes.values()].flat().map(effect => effect.rule)])]),
		...relevant.environment.flatMap(event => event.text),
		...reads.flatMap(item => [...item.nouns, ...item.given, ...item.definitions, ...item.tables]),
	])
}

const cpu = (): number => {
	const { user, system } = process.threadCpuUsage()
	return (user + system) / 1000
}
const finite = (value: number | undefined): number => value === undefined || !Number.isFinite(value) ? 1 : value
const keyOf = (rows: ReadonlyMap<string, number>): string => JSON.stringify([...rows])
const whatKey = (what: What): string => 'operation' in what ? `${what.operation}/${what.outcome}` : `${what.lifecycle}/${what.event}`
const mapValues = (map: ReadonlyMap<string, unknown>, change: (key: string, value: unknown) => unknown): ReadonlyMap<string, unknown> => new Map([...map].map(([key, value]) => [key, change(key, value)]))

/** 狀態裡的每一個名字，都照舊。 */
function namesIn(names: Names, { exists, nouns, others }: State): Renaming {
	const found = new Map<string, string>()
	const look = (noun: string, value: unknown): void => void mapNames(names, noun, value, (key) => {
		found.set(key, nameOf(key))
		return undefined
	})
	for (const [noun, value] of [...exists, ...nouns, ...[...others].flatMap(([kind, all]) => all.flatMap(one => [[kind, one.name] as const, ...one.nouns]))]) look(noun, value)
	return found
}

/** 一個狀態換了名字之後的內容；清單和主體不管順序。 */
function contentOf(world: ExpressionWorld, values: Names, { exists, nouns, others }: State, names: Renaming): string {
	const change = (noun: string, value: unknown) => rename(values, noun, value, names)
	const { exists: here, nouns: own, others: all } = normalise(world, NO_NAMES, { exists: mapValues(exists, change), nouns: mapValues(nouns, change), picked: [], others: new Map([...others].map(([kind, ones]) => [kind, ones.map(one => ({ ...one, name: change(kind, one.name), nouns: mapValues(one.nouns, change) }))])) })
	return textOf([[...here.values()], [...own.values()], [...all.values()].map(ones => ones.map(one => [one.name, [...one.nouns.values()], [...one.lifecycles.values()]]))])
}

/** 多放一個的那一次還碰到別的限定時，一起列出來：第三個主體做的事可能是被它擋住的。 */
function withLimits(answer: ClaimAnswer, more: readonly Limit[]): ClaimAnswer {
	if (answer.status !== 'holds') return answer
	const placeOf = (limit: Limit): string => JSON.stringify({ ...limit, most: undefined })
	const listed = new Set(answer.limits.map(placeOf))
	return { ...answer, limits: [...answer.limits, ...more.filter(limit => !listed.has(placeOf(limit)))] }
}

function shown(trace: TransitionTrace<State, Label>, asked: Asked): Trace {
	return { start: trace.start.state, asked, watchedFrom: trace.watchedFrom, steps: trace.steps.map(({ label, doubts, ...step }) => ({ label, ...('state' in step ? { state: step.state } : {}), ...(doubts ? { doubts: doubts.map(reasonOf) } : {}) })) }
}

/** 每一組都沒有要看的時刻、前提都沒有成立，整條才算（D570 (4)(8)）。 */
function together(all: readonly ('subject' | 'premise' | 'unsure' | undefined)[]): 'subject' | 'premise' | 'unsure' | undefined {
	if (all.includes(undefined)) return undefined
	return all.includes('unsure') ? 'unsure' : all.every(item => item === 'subject') ? 'subject' : 'premise'
}

