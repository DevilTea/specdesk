import { UNKNOWN_VALUE, type ExpressionUnknown } from 'bedrock/expression'

import type { ExpressionWorld } from '../expression-world'
import { mayLack, refReferences } from '../noun-type'
import type { StoredOutcome } from '../operation'
import { firstUnavailable, fireEvents } from '../operation-lifecycle'
import { chooseOutcomes } from './choose'
import { canonical, compileEffects, identities, IN_MOMENT, refsTo, type CompiledEffects } from './effects'
import { createEvaluator, type Evaluator, type Truth } from './evaluate'
import { mayNotBeGiven, notGiven, reachOf, readNoun, readSnapshot, unknownReads, type Moment, type View } from './moment'
import { operationParts, type OperationParts, type OutcomePart } from './parts'
import { distinctReasons, type Reason } from './reasons'
import { lifecycleSubject, operationTouches, ownerOf } from './subjects'

/**
 * 呼叫一個操作一次會怎樣（17 §1.4、§1.5〔共識：D555、D557、D570〕）：給一個時刻和一組參數，列出每一種可能。
 *
 * 只算規格自己的規則。筆數、數字的上下限和主體的個數（17 §5.1）不在這裡擋：超出的那一步照樣算得出做完的樣子，由走狀態的那一層決定要不要擋（D571 (3) 要看被擋下來的那一步做完會怎樣）。
 */
export type Call = Readonly<{
	operation: string
	/** 操作之前。碰到的主體是這次要建立的那一個時，屬於它的名詞是 `initial`（17 §1.2），由呼叫端放好。 */
	moment: Moment
	/** 每一個參數的值，寫法和 {@link Moment} 相同。 */
	params: ReadonlyMap<string, unknown>
	/** 這個結果的 `choices` 可以挑的值；結果有 `choices` 時才會問。 */
	picks?: (outcome: StoredOutcome) => Picks
	/** 用名詞指出來的主體已經有了沒有；結果要建立它時才會問。`fresh` 挑的一定還沒有，也由呼叫端回答。 */
	exists?: (subject: string, value: unknown) => Truth
	/**
	 * **除了 `subject` 以外的每一個主體**，存的這個名詞做這一步之前的值；`subject` 是 null 時就是全部。`subject` 是指出主體的那個名詞的值（這次給的或挑的）；不知道是哪一個時不會問。和 `moment` 有沒有列這個名詞無關。
	 * 操作讓清單少一筆時，要看它們存的 `ref` 還指不指得到（D573 (2)）。
	 *
	 * **給不齊就要回 undefined，只給一部分會說錯**：漏掉的那一個可能指到不見的那一筆，這一步卻會說成確定做得到。那種主體沒有全部放進來、或有一個的值沒有列時都是給不齊；
	 * 值不知道的列成 `UNKNOWN_VALUE`。**不包括這次要建立的那一個**：它的值要列在 `moment`。`subject` 是 {@link IN_MOMENT} 時，要扣的是 `moment` 裡的那一個（沒有名詞或這次沒有指出是哪一個）。回 undefined 和沒有給這個函式一樣，一律多算一步「不知道會變成什麼」。
	 */
	others?: (noun: string, subject: unknown) => readonly unknown[] | undefined
}>

/**
 * `complete` 是值全部列出來了；沒有全部列出來時，挑不挑得到可能看不出來。
 *
 * 有挑得到的、又沒有全部列出來時，**沒列的值會走到哪裡不會出現在答案裡**，也沒有標：由呼叫端記住少試了值（17 §5.1「只試了幾個值」），不能當成全部的走法。
 */
export type Picks = Readonly<{ options: readonly Pick[]; complete: boolean; /** 一個確定挑得到的都沒有時，不知道挑不挑得到的原因；沒有給是 `choice_impossible`。 */ short?: readonly Reason[] }>
/** 挑的一組值。`moment` 是挑了之後才知道碰到誰時，限制和 `effect` 讀到的時刻；`doubts` 是這一組能不能挑本來就不確定的原因。 */
export type Pick = Readonly<{ values: ReadonlyMap<string, unknown>; moment?: Moment; doubts?: readonly Reason[] }>

/** 一種可能。`doubts` 是空的，就是確定做得到。 */
export type Step =
	| Readonly<{
		kind: 'done'
		/** 最後發生的結果（換掉之後的）。 */
		outcome: string
		doubts: readonly Reason[]
		picked: ReadonlyMap<string, unknown>
		/** 改到的名詞做完之後的值，和不知道的那幾個為什麼不知道；沒有列的不變。 */
		nouns: ReadonlyMap<string, unknown>
		why: ReadonlyMap<string, readonly Reason[]>
		/** 走過事件的 Lifecycle 做完之後的快照。 */
		lifecycles: ReadonlyMap<string, number | ExpressionUnknown>
		/** 建立了哪一份 Lifecycle 的主體。 */
		created?: string
		/** 挑到的主體已經有了、照 `whenExists` 換掉時，換掉之前挑到的那一個。 */
		taken?: unknown
	}>
	/** 不知道會變成什麼（17 §1.5）：做完之後什麼都不知道。`reasons` 只有 `value_out_of_type`、`doubts` 又是空的時，這一步確定不合型別；前面每一步也都確定做得到，才是 C 級。 */
	| Readonly<{ kind: 'lost'; outcome?: string; doubts: readonly Reason[]; reasons: readonly Reason[]; picked: ReadonlyMap<string, unknown> }>

export { IN_MOMENT }
export type Stepper = (call: Call) => readonly Step[]

const NOTHING: ReadonlyMap<string, never> = new Map<string, never>()
const NO_PICKS: Picks = { options: [], complete: false }

/**
 * 對很多個時刻重複呼叫；編譯過的定義和 `effect` 跟著它留著，走完就丟。`nouns` 是要看的名詞（和主張有關的，`relevant.ts`），沒有給時是全部：其他名詞改成什麼不算。`evaluator` 給想換一種求值的（`coverage.ts`）。
 */
export function createStepper(world: ExpressionWorld, { nouns, evaluator = createEvaluator(world) }: Readonly<{ nouns?: ReadonlySet<string>; evaluator?: Evaluator }> = {}): Stepper {
	const compiled = new Map<string, CompiledEffects | undefined>()
	const effectsOf = (operation: string, part: OutcomePart) => {
		const { id } = part.outcome
		if (!compiled.has(id)) compiled.set(id, compileEffects(world, evaluator, operation, part, nouns))
		return compiled.get(id)
	}

	return (call) => {
		const parts = operationParts(world, call.operation)
		if (!parts) return [{ kind: 'lost', doubts: [], reasons: [{ code: 'spec_invalid', operation: call.operation }], picked: NOTHING }]
		const view: View = { moment: call.moment, given: call.params }
		/** 這次給的 `ref` 不一定給得出來：每一種可能都不確定（D574 (2)）。 */
		const given = listsUnclear(world, view, parts.params, { operation: call.operation })
		const chosen = chooseOutcomes(world, evaluator, parts, view)
		if (chosen.length === 0) return [{ kind: 'lost', doubts: [], reasons: [{ code: 'spec_invalid', operation: call.operation }], picked: NOTHING }]
		const finish = (from: Replaced): readonly Finished[] => from.kind === 'lost' ? [{ step: { ...from, picked: NOTHING } }] : finished(from.outcome, from.doubts)

		const finished = (outcome: StoredOutcome, before: readonly Reason[]): readonly Finished[] => {
			const at = { operation: call.operation, outcome: outcome.id }
			const part = parts.outcomes.find(item => item.outcome.id === outcome.id)!
			const unclear = operationTouches(world, call.operation).unclear.get(outcome.id) ?? []
			const doubts = distinctReasons([...before, ...unclear.length > 0 ? [{ code: 'subject_unclear' as const, ...at }] : []])
			const lost = (reasons: readonly Reason[], more: readonly Reason[] = [], picked: ReadonlyMap<string, unknown> = NOTHING): Finished => ({ step: { kind: 'lost', outcome: outcome.id, doubts: distinctReasons([...doubts, ...more]), reasons, picked } })
			const { choices = [] } = outcome
			const created = outcome.creates === undefined ? undefined : lifecycleSubject(world, outcome.creates)
			// 沒有用名詞指出來的，每次都是新的一個。
			const named = created !== undefined && world.noun(created) !== undefined ? created : undefined
			const byPick = choices.some(choice => choice.noun === named)
			if (named !== undefined && !byPick && !call.params.has(named)) return [lost([{ code: 'spec_invalid', ...at, noun: named }])]

			/** 要建立的已經有了就換掉（第 3 點）；`go` 是還沒有時接著做的。 */
			const unlessExists = (value: unknown, more: readonly Reason[], picked: ReadonlyMap<string, unknown>, go: (more: readonly Reason[]) => readonly Finished[]): readonly Finished[] => {
				if (value === null) return [lost([{ code: 'subject_not_given', ...at, noun: named! }], more, picked)]
				const exists = value === UNKNOWN_VALUE ? 'unknown' : call.exists?.(named!, value) ?? 'unknown'
				const unsure: readonly Reason[] = exists === 'unknown' ? [...more, { code: 'value_unknown', ...at, nouns: [named!] }] : more
				// 選填的，不知道這次有沒有給。
				const absent = value === UNKNOWN_VALUE && mayLack(world.noun(named!)?.type) ? [lost([{ code: 'subject_not_given', ...at, noun: named! }], unsure, picked)] : []
				const taken = parts.operation.outcomes.find(item => item.id === outcome.whenExists)
				const replaced = (): Finished => taken
					? { step: { kind: 'done', outcome: taken.id, doubts: distinctReasons([...doubts, ...unsure]), picked: NOTHING, nouns: NOTHING, why: NOTHING, lifecycles: NOTHING, ...byPick ? { taken: value } : {} }, selected: { outcome: taken, doubts: [...before, ...unsure] } }
					: lost([{ code: 'exists_unhandled', ...at }], unsure)
				return [...absent, ...exists === false ? [] : [replaced()], ...exists === true ? [] : go(unsure).map(item => ({ ...item, selected: { outcome, doubts: [...before, ...unsure] } }))]
			}
			const known = (items: readonly Finished[]): readonly Finished[] => named === undefined ? items.map(item => ({ ...item, selected: { outcome, doubts: before } })) : items
			const make = (more: readonly Reason[], picked: ReadonlyMap<string, unknown>, moment: Moment) => done({ part, doubts: distinctReasons([...doubts, ...more]), picked, view: { moment, given: new Map([...call.params, ...picked]) }, created })
			const pick = (more: readonly Reason[]): readonly Finished[] => {
				if (choices.length === 0) return make(more, NOTHING, call.moment)
				const { options, complete, short }: Picks = call.picks?.(outcome) ?? NO_PICKS
				/** 挑的是清單現在有的一筆；`fresh` 是還沒有的，不看清單。 */
				const stored = choices.filter(choice => !choice.fresh).map(choice => choice.noun)
				let sure = false
				let unsure = !complete || stored.flatMap(noun => refReferences(world.noun(noun)?.type)).some(({ target }) => !Array.isArray(storedList(world, view, target)))
				const found = options.flatMap((option): readonly Finished[] => {
					const seen: View = { moment: option.moment ?? call.moment, given: new Map([...call.params, ...option.values]) }
					const held = part.limits.map(limit => ({ limit, holds: evaluator.predicate(limit.predicate, seen) }))
					if (held.some(item => item.holds === false)) return []
					const open = [...more, ...option.doubts ?? [], ...listsUnclear(world, seen, stored, at), ...held.flatMap(({ limit, holds }) => holds === true ? [] : unknownReads(world, seen, limit.reads, { ...at, rule: limit.rule, predicate: limit.predicate }))]
					if (open.length === more.length) sure = true
					else unsure = true
					const go = (all: readonly Reason[]) => make(all, option.values, seen.moment)
					return byPick ? unlessExists(option.values.get(named!), open, option.values, go) : go(open)
				})
				const impossible: readonly Reason[] = choices.map(({ noun }) => ({ code: 'choice_impossible', ...at, noun }))
				return sure ? found : [...found, unsure ? lost(short ?? impossible, [...more, ...short ?? impossible]) : lost(impossible, more)]
			}
			return named !== undefined && !byPick ? unlessExists(call.params.get(named), [], NOTHING, pick) : known(pick([]))
		}

		/** 挑好了，也確定（或當成）還沒有：算 `effect`，走事件。 */
		const done = ({ part, doubts: before, picked, view: seen, created }: Readonly<{ part: OutcomePart; doubts: readonly Reason[]; picked: ReadonlyMap<string, unknown>; view: View; created: string | undefined }>): readonly Finished[] => {
			const { outcome } = part
			const at = { operation: call.operation, outcome: outcome.id }
			// 結果用到的主體，這次沒有給。
			const used = [...outcome.changes.flatMap((noun) => {
				const owner = ownerOf(world, noun)
				return owner.kind === 'subject' ? [owner.subject] : []
			}), ...(outcome.events ?? []).flatMap(event => lifecycleSubject(world, event.lifecycleId) ?? []), ...created === undefined ? [] : [created]]
			const missing = [...new Set(used)].filter(subject => notGiven(seen, subject))
			// 不知道有沒有給的：可能沒有給，兩步都只算可能。
			const unsure = [...new Set(used)].filter(subject => mayNotBeGiven(world, seen, subject))
			const doubts = unsure.length > 0 ? distinctReasons([...before, { code: 'value_unknown', ...at, nouns: unsure.sort() }]) : before
			const lost = (reasons: readonly Reason[], more: readonly Reason[] = []): Finished => ({ step: { kind: 'lost', outcome: outcome.id, doubts: distinctReasons([...doubts, ...more]), reasons, picked } })
			const notHere = (subjects: readonly string[]) => lost(subjects.map(noun => ({ code: 'subject_not_given', ...at, noun })))
			if (missing.length > 0) return [notHere(missing)]
			const absent = unsure.length > 0 ? [notHere(unsure)] : []
			const effects = effectsOf(call.operation, part)
			if (!effects) return [...absent, lost([{ code: 'spec_invalid', ...at }])]
			const { values, why, outside, mayOutside, doubts: conflicts } = effects(seen, call.others)
			if (outside.length > 0) return [...absent, lost(outside, conflicts)]
			const lifecycles = new Map<string, number | ExpressionUnknown>()
			for (const [lifecycle, events] of eventsOf(outcome)) {
				const start = startOf(world, seen, lifecycle, created)
				const reach = reachOf(world, lifecycle)
				const [end] = reach && typeof start === 'number' ? fireEvents(reach, [start], events) : []
				lifecycles.set(lifecycle, end ?? UNKNOWN_VALUE)
			}
			const open = [...conflicts, ...mayOutside]
			const step: Step = { kind: 'done', outcome: outcome.id, doubts: distinctReasons([...doubts, ...open]), picked, nouns: values, why, lifecycles, ...outcome.creates === undefined ? {} : { created: outcome.creates } }
			return [...absent, { step }, ...mayOutside.length > 0 ? [lost(mayOutside, open)] : []]
		}

		const selected = chosen.flatMap(item => replacements(world, parts, view, item.outcome, item.doubts)).flatMap(finish)
		// 外部決定的結果取代選到的結果（第 5 點）：選到的（換掉之後的）是確定的成功時，它也是確定的；看不出是不是成功時，原因和選到的相同。
		const passed = selected.filter(item => item.selected?.outcome.kind !== 'failure')
		const unsure = passed.some(item => item.selected?.doubts.length === 0) ? [] : distinctReasons(passed.flatMap(({ step, selected: known }) => known?.doubts ?? [...step.doubts, ...step.kind === 'lost' ? step.reasons : []]))
		const external = parts.operation.outcomes.filter(outcome => outcome.source === 'environment').flatMap((outcome) => {
			const doubts: readonly Reason[] = passed.length > 0 ? unsure : [{ code: 'external_after_failed_condition', operation: call.operation, outcome: outcome.id }]
			return replacements(world, parts, view, outcome, doubts).flatMap(finish)
		})
		return surest([...selected, ...external].map(({ step }) => given.length > 0 ? { ...step, doubts: distinctReasons([...step.doubts, ...given]) } : step))
	}
}

/** 存下來的那一份清單；同名的參數不算。 */
const storedList = (world: ExpressionWorld, view: View, list: string): unknown => readNoun(world, view.given.has(list) ? { ...view, given: new Map([...view.given].filter(([id]) => id !== list)) } : view, list)

/**
 * 這幾個參數（或挑的值）裡的 `ref`，指的清單不知道有哪幾筆的（17 §1.5〔共識：D574 (2)〕）：清單可能是空的，沒有東西可以給。知道有幾筆、只是有幾筆的識別值不知道時，給的那一筆找得到就不算。沒有給的不用看。
 */
function listsUnclear(world: ExpressionWorld, view: View, given: Iterable<string>, at: Readonly<{ operation: string; outcome?: string }>): readonly Reason[] {
	const unclear = new Set<string>()
	for (const noun of given) {
		const type = world.noun(noun)?.type
		for (const { target } of refReferences(type)) {
			const list = world.noun(target)?.type
			const items = list?.type === 'list' ? identities(list, storedList(world, view, target)) : undefined
			if (refsTo(type!, target, view.given.get(noun)).some(ref => !items || (items.open && ref !== UNKNOWN_VALUE && !items.known.includes(canonical(ref))))) unclear.add(target)
		}
	}
	return unclear.size > 0 ? [{ code: 'value_unknown', ...at, nouns: [...unclear].sort() }] : []
}

/** `selected` 是選到的結果（17 §1.4 第 4 點）和那時的 `doubts`，做完之後怎樣不管；還看不出選到什麼就不知道會變成什麼時沒有。 */
type Finished = Readonly<{ step: Step; selected?: Readonly<{ outcome: StoredOutcome; doubts: readonly Reason[] }> }>
type Replaced = Readonly<{ kind: 'done'; outcome: StoredOutcome; doubts: readonly Reason[] }> | Readonly<{ kind: 'lost'; outcome: string; doubts: readonly Reason[]; reasons: readonly Reason[] }>

/** 每一份 Lifecycle 觸發的事件，照寫的順序。 */
function eventsOf(outcome: StoredOutcome): ReadonlyMap<string, readonly string[]> {
	const found = new Map<string, string[]>()
	for (const { lifecycleId, event } of outcome.events ?? []) found.set(lifecycleId, [...found.get(lifecycleId) ?? [], event])
	return found
}

/** 事件從哪一個快照開始走：這個結果建立的主體是新的，從初始狀態（D493 (3)）。 */
const startOf = (world: ExpressionWorld, view: View, lifecycle: string, created: string | undefined): number | ExpressionUnknown =>
	created !== undefined && lifecycleSubject(world, lifecycle) === created ? 0 : readSnapshot(world, view, lifecycle)

/** 事件不可用就換掉（17 §1.4 第 2 點）；不知道在哪個狀態時，每一個狀態會換成的都可能。 */
function replacements(world: ExpressionWorld, parts: OperationParts, view: View, outcome: StoredOutcome, before: readonly Reason[], passed: readonly string[] = []): readonly Replaced[] {
	const { outcomes } = parts.operation
	const at = { operation: parts.operation.id, outcome: outcome.id }
	if (passed.includes(outcome.id)) return [{ kind: 'lost', outcome: outcome.id, doubts: before, reasons: [{ code: 'unavailable_unhandled', ...at }] }]
	const created = outcome.creates === undefined ? undefined : lifecycleSubject(world, outcome.creates)
	let doubts = before
	/** 每一種可能：各份 Lifecycle 停在哪一個事件。 */
	let stops: readonly (readonly Readonly<{ lifecycle: string; event: string; next?: string | undefined }>[])[] = [[]]
	for (const [lifecycle, events] of eventsOf(outcome)) {
		const reach = reachOf(world, lifecycle)
		if (!reach) return [{ kind: 'lost', outcome: outcome.id, doubts: before, reasons: [{ code: 'spec_invalid', ...at, lifecycle }] }]
		const start = startOf(world, view, lifecycle, created)
		if (typeof start !== 'number') doubts = distinctReasons([...doubts, ...unknownReads(world, view, { nouns: new Set(), given: new Set(), lifecycles: new Set([lifecycle]) }, at)])
		const own = outcome.events!.filter(event => event.lifecycleId === lifecycle)
		const found = new Set((typeof start === 'number' ? [start] : reach.rows.map((_, row) => row)).map(row => firstUnavailable(reach, row, events)))
		stops = stops.flatMap(known => [...found].map(position => own[position] ? [...known, { lifecycle, event: own[position].event, next: own[position].whenUnavailable }] : known))
	}
	return stops.flatMap((stopped): readonly Replaced[] => {
		if (stopped.length === 0) return [{ kind: 'done', outcome, doubts }]
		const unhandled = stopped.filter(item => item.next === undefined)
		if (unhandled.length > 0) return [{ kind: 'lost', outcome: outcome.id, doubts, reasons: unhandled.map(({ lifecycle, event }) => ({ code: 'unavailable_unhandled', ...at, lifecycle, event })) }]
		const next = outcomes.find(item => stopped.some(stop => stop.next === item.id))
		return next ? replacements(world, parts, view, next, doubts, [...passed, outcome.id]) : [{ kind: 'lost', outcome: outcome.id, doubts, reasons: [{ code: 'spec_invalid', ...at }] }]
	})
}

/** 好幾條路得到同一種可能時，留最確定的那一個。 */
function surest(steps: readonly Step[]): readonly Step[] {
	if (steps.length < 2) return steps
	const found = new Map<string, Step>()
	for (const step of steps) {
		const { doubts, ...rest } = step
		const key = JSON.stringify(rest, (_, value: unknown) => value === UNKNOWN_VALUE ? '\u0000unknown' : value instanceof Map ? [...value].sort(([left], [right]) => String(left) < String(right) ? -1 : 1) : value)
		const known = found.get(key)
		if (!known || doubts.length < known.doubts.length) found.set(key, step)
	}
	return [...found.values()]
}
