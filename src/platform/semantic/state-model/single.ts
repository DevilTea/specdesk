import { UNKNOWN_VALUE, type ExpressionUnknown } from 'bedrock/expression'
import type { TransitionMoves, TransitionReasons, TransitionStart, TransitionStep, TransitionSystem } from 'bedrock/transitions'

import { guardsOfLifecycle } from '../examples-check'
import type { ExpressionWorld } from '../expression-world'
import { OUTSIDE_FIELD } from '../noun-state'
import { mayLack } from '../noun-type'
import type { StoredOutcome } from '../operation'
import { fireEvents, firstUnavailable } from '../operation-lifecycle'
import type { ClaimConditions, Happened } from './conditions'
import type { Evaluator } from './evaluate'
import { hasUnknown, reachOf, unknownReads, type Moment } from './moment'
import { normalise, textOf, type Renaming } from './names'
import { numberOf, order } from './numbers'
import { operationParts, type EnvironmentEvent, type OperationParts } from './parts'
import { distinctReasons, reasonText, type Reason } from './reasons'
import type { Relevant } from './relevant'
import type { Pick, Picks, Step, Stepper } from './step'
import { creatorsOf, environmentTouches, lifecycleSubject, operationTouches, ownerOf } from './subjects'
import { nounPlace } from './terms'
import { isIdentity, placesIn, valuesAt, type Bounds, type Domain, type NameGroup, type Values } from './values'

/**
 * 每一種主體最多放一個時，一份規格的起點和下一步（17 §1.2、§1.3、§5.1〔共識：D554、D555〕），交給 `bedrock/transitions` 走。
 *
 * 別的主體做的事不放：和主張有沒有關係由 {@link othersMatter} 看，有關係時不能說成立，也不能說走不到。放進來的每一步都真的做得到，所以找到的反例和走法照樣算。
 */
export type State = Readonly<{
	/** 主體 → 有沒有了。主張沒有說到的那幾種，另外記它是哪一個。 */
	exists: ReadonlyMap<string, unknown>
	/** 會變的（和起點各不相同的）名詞；設定不在裡面。 */
	nouns: ReadonlyMap<string, unknown>
	lifecycles: ReadonlyMap<string, number | ExpressionUnknown>
	/** 不會再被 `fresh` 挑到的名字：它挑過的，和沒有放進來的主體用掉的。後來從清單刪掉、還存在別處的也算。 */
	picked: readonly string[]
	/** 剛做的事符不符合主張的每一個 `happens`；沒有做事、或全部不符合時是 undefined。 */
	happened: Happened | undefined
}>

export type Label =
	| Readonly<{ kind: 'call'; operation: string; outcome?: string | undefined; params: ReadonlyMap<string, unknown>; picked: ReadonlyMap<string, unknown> }>
	| Readonly<{ kind: 'event'; lifecycle: string; event: string }>
	| Readonly<{ kind: 'free'; noun: string; value: unknown }>
	| Readonly<{ kind: 'idle' }>

/** 因為範圍被擋下來的一步：哪個操作的哪個結果，超出的是哪幾份清單、哪幾個數（`placeKey`），和做完會變成怎樣。 */
export type Blocked = Readonly<{ operation: string; outcome: string; by: readonly string[]; after: State }>

/** 做得成的一步：哪個操作的哪個結果，走到哪一個狀態。 */
export type Taken = Readonly<{ operation: string; outcome: string; key: string }>

/** 走的時候順便看的東西；每個狀態只叫一次。 */
export type Observer = Readonly<{
	expanded?: (state: State, key: string, moves: Readonly<{ to: readonly string[]; made: readonly Taken[]; blocked: readonly Blocked[] }>) => void
	/** 有一步因為這個數（`placeKey`）太大或太小被擋下來。 */
	capped?: (key: string, side: 'min' | 'max') => void
	happened?: (what: Readonly<{ operation: string; outcome: string }> | Readonly<{ lifecycle: string; event: string }>) => void
}>

/** 一組要問的：主張說的主體叫什麼，和 `for` 的值。 */
export type Asked = Readonly<{ names: ReadonlyMap<string, unknown>; given: ReadonlyMap<string, unknown> }>

export type Single = Readonly<{
	system: TransitionSystem<State, Label>
	momentOf: (state: State) => Moment
	/** 主張說的主體都有了。 */
	here: (state: State) => boolean
	/** 一步做完、還沒有換名字的樣子；重放用。 */
	apply: (state: State, label: Label) => readonly Readonly<{ step: Step | undefined; to: State; names: Renaming }>[]
	/** 不知道的名詞為什麼不知道。 */
	origins: ReadonlyMap<string, readonly Reason[]>
	starts: number
	/** 起點太多，沒有列完。 */
	overflow: boolean
}>

export type SingleOptions = Readonly<{
	world: ExpressionWorld
	relevant: Relevant
	values: Values
	stepper: Stepper
	evaluator: Evaluator
	conditions: ClaimConditions
	/** 每份清單最多幾筆。 */
	rows: ReadonlyMap<string, number>
	/** 會自己加減的數看到多少為止。 */
	bounds: Bounds
	asked: Asked
	/** 沒有地方讀的參數。 */
	unread: (operation: string, noun: string) => boolean
	/** 起點符不符合 `assume`；沒有給時都符合。 */
	assume?: (moment: Moment) => true | false | readonly Reason[]
	/** 參數、挑的值改試這些；沒有給或回 undefined 時照 `values`。 */
	given?: (operation: string, noun: string) => Domain | undefined
	/** 名字不換、清單不排（重放）。 */
	plain?: boolean
	observer?: Observer
	maxStarts: number
}>

const EMPTY: ReadonlyMap<string, never> = new Map<string, never>()

export function singleSystem({ world, relevant, values, stepper, evaluator, conditions, rows, bounds, asked, unread, assume, given: replaced, plain, observer, maxStarts }: SingleOptions): Single {
	const about = relevant.claim.subjects
	const stored = [...relevant.nouns.keys()].filter(noun => ownerOf(world, noun).kind !== 'none').sort()
	const constants = new Map(stored.flatMap((noun) => {
		const value = values.constant(noun)
		return value === undefined ? [] : [[noun, value] as const]
	}))
	const changing = stored.filter(noun => !constants.has(noun))
	const subjectOf = (noun: string): string | undefined => {
		const owner = ownerOf(world, noun)
		return owner.kind === 'subject' ? owner.subject : undefined
	}
	const subjects = [...relevant.subjects.keys()].sort()
	const placed = new Set([...changing.flatMap(noun => subjectOf(noun) ?? []), ...[...relevant.lifecycles.keys()].flatMap(id => lifecycleSubject(world, id) ?? [])])
	const lifecycles = [...relevant.lifecycles.keys()].sort()
	const created = (subject: string): boolean => creatorsOf(world, subject).length > 0
	const named = (subject: string): boolean => world.noun(subject) !== undefined
	const outside = (noun: string): unknown => world.noun(noun)?.data[OUTSIDE_FIELD]
	const origins = new Map<string, readonly Reason[]>()
	const because = (noun: string, reasons: readonly Reason[]) => void origins.set(noun, distinctReasons([...origins.get(noun) ?? [], ...reasons]))

	const here = (state: State): boolean => [...about].every(subject => state.exists.get(subject) !== false)
	const momentOf = ({ nouns, lifecycles: at }: State): Moment => ({ nouns: constants.size > 0 ? new Map([...constants, ...nouns]) : nouns, lifecycles: at })

	// ---- 名字 ----
	const listAt = (state: State, noun: string): unknown => state.nouns.get(noun) ?? constants.get(noun)
	const inState = (state: State, group: NameGroup): readonly string[] => {
		const found = new Set<string>()
		for (const place of group.stored) for (const value of valuesAt(listAt(state, place.noun), place.fields)) for (const item of Array.isArray(value) ? value : [value]) if (typeof item === 'string') found.add(item)
		for (const [subject, value] of state.exists) if (typeof value === 'string' && values.group(subject) === group) found.add(value)
		return [...found].sort()
	}
	const fixed = (group: NameGroup): readonly string[] => [...asked.names, ...asked.given].filter(([noun, value]) => typeof value === 'string' && values.group(noun) === group).map(([, value]) => value as string)
	/** 這一組可以給的名字：寫出來的、現在有的、這次已經用過的，和一個全新的。 */
	const namesFor = (state: State, group: NameGroup, taken: Iterable<unknown>): Readonly<{ known: readonly string[]; next: string }> => {
		const own = [...taken].filter((item): item is string => typeof item === 'string' && group.indexOf(item) !== undefined)
		const known = [...new Set([...group.reserved, ...fixed(group), ...inState(state, group), ...own])]
		let index = 0
		while (known.includes(group.generic(index))) index++
		return { known, next: group.generic(index) }
	}
	const identities = identitiesOf(world)
	const dated = datedNames(world, values)
	/**
	 * `fresh` 挑得到這個名字（17 §1.1）：不是現在的識別值、一開始就有的識別值、以前挑過的、這次的參數。`text` 還要避開寫出來的，整數不用。
	 * 存在別的地方、但不是上面這幾種的（傳進來記著的、刪掉的那一筆的），仍然挑得到。
	 */
	const mayPick = (state: State, noun: string, group: NameGroup, taken: readonly unknown[]): (value: string) => boolean => {
		const present = new Set([...identities.flatMap(place => valuesAt(listAt(state, place.noun), place.fields)), ...[...state.exists].filter(([subject, value]) => value !== false && created(subject)).map(([subject, value]) => about.has(subject) ? asked.names.get(subject) : value)])
		const written = new Set(values.written(noun))
		return value => (!group.reserved.includes(value) || (group.integers && written.has(value))) && !present.has(value) && !dated.has(value) && !state.picked.includes(value) && !taken.includes(value)
	}
	/** `fresh` 可以挑的名字：現在有的、`for` 的值和寫出來的編號裡挑得到的，和一個全新的。 */
	const newNames = (state: State, noun: string, group: NameGroup, taken: readonly unknown[]): readonly string[] => {
		const { known, next } = namesFor(state, group, taken)
		return [...known.filter(mayPick(state, noun, group, taken)), next]
	}
	const pickedBy = (state: State, { outcomes }: OperationParts, outcome: string | undefined, picked: ReadonlyMap<string, unknown>, others: readonly unknown[]): readonly string[] => {
		const found = (outcomes.find(item => item.outcome.id === outcome)?.outcome.choices ?? []).flatMap(({ noun, fresh }) => fresh && values.group(noun) ? [picked.get(noun)] : [])
		const names = [...found, ...others].filter(value => typeof value === 'string')
		return names.length === 0 ? state.picked : [...new Set([...state.picked, ...names])].sort()
	}
	/** 一個值可以給哪些。 */
	const optionsFor = (state: State, noun: string, taken: Iterable<unknown>): Readonly<{ values: readonly unknown[]; complete: boolean }> => {
		const type = world.noun(noun)?.type
		const absent = type && mayLack(type) ? [null] : []
		const group = values.group(noun)
		if (!group || type?.type === 'set') return values.domain(noun)
		const { known, next } = namesFor(state, group, taken)
		return { values: [...absent, ...known.filter(value => !group.reserved.includes(value) || values.written(noun).includes(value)), next], complete: true }
	}

	// ---- 起點 ----
	let overflow = false
	const starts: TransitionStart<State>[] = []
	const begin = () => {
		const empty: State = { exists: new Map(subjects.map(subject => [subject, !created(subject)])), nouns: EMPTY, lifecycles: new Map(lifecycles.map(id => [id, 0])), picked: [], happened: undefined }
		let found: readonly Readonly<{ state: State; doubts: readonly Reason[] }>[] = [{ state: empty, doubts: [] }]
		const grow = (into: (state: State) => readonly Readonly<{ state: State; doubts?: readonly Reason[] }>[]) => {
			const next: { state: State; doubts: readonly Reason[] }[] = []
			for (const { state, doubts } of found) for (const item of into(state)) {
				if (next.length > maxStarts) {
					overflow = true
					break
				}
				next.push({ state: item.state, doubts: [...doubts, ...item.doubts ?? []] })
			}
			found = next
		}
		const put = (state: State, noun: string, value: unknown): State => ({ ...state, nouns: new Map([...state.nouns, [noun, value]]) })
		// 一開始就在、用名詞指出來、又有放值的主體：放進來的是哪一個。主張說的那一個由 `asked` 決定。
		for (const subject of subjects) if (!about.has(subject) && !created(subject) && named(subject) && placed.has(subject)) grow(state => optionsFor(state, subject, []).values.filter(value => value !== null).map(value => ({ state: { ...state, exists: new Map([...state.exists, [subject, value]]) } })))
		for (const noun of changing) {
			const initial = values.initial(noun)
			const subject = subjectOf(noun)
			const guess: Reason = { code: 'start_guessed', noun }
			if (initial !== undefined) grow(state => [{ state: put(state, noun, initial) }])
			else if (outside(noun) !== undefined) grow(state => optionsFor(state, noun, []).values.map(value => ({ state: put(state, noun, value) })))
			else if (subject !== undefined && created(subject)) {
				because(noun, [guess])
				grow(state => [{ state: put(state, noun, UNKNOWN_VALUE) }])
			}
			else if (world.noun(noun)?.type?.type === 'list') grow(state => [{ state: put(state, noun, []), doubts: [guess] }])
			else grow(state => optionsFor(state, noun, []).values.map(value => ({ state: put(state, noun, value), doubts: [guess] })))
		}
		const seen = new Set<string>()
		for (const { state, doubts: guessed } of found) {
			const holds = assume?.(momentOf(state)) ?? true
			if (holds === false) continue
			const doubts = holds === true ? guessed : [...guessed, ...holds]
			const { state: normal } = settle(state)
			const key = keyOf(normal)
			if (seen.has(key)) continue
			seen.add(key)
			starts.push(doubts.length > 0 ? { state: normal, doubts: reasonsOf(doubts) } : { state: normal })
		}
	}

	const settle = (state: State): Readonly<{ state: State; names: Renaming }> => {
		if (plain) return { state, names: EMPTY }
		const { exists, nouns, picked, names } = normalise(world, values.groups, state)
		return { state: { ...state, exists, nouns, picked }, names }
	}
	const keyOf = ({ exists, nouns, lifecycles: at, picked, happened }: State): string => textOf([[...exists.values()], picked, changing.map(noun => nouns.get(noun)), lifecycles.map(id => at.get(id)), happened ? [happened.truths, happened.unclear] : null])

	/** 做完之後超出範圍的清單和數字。 */
	const beyond = (before: State, after: State): readonly string[] => {
		const found: string[] = []
		for (const [noun, most] of rows) {
			const [old, value] = [before.nouns.get(noun), after.nouns.get(noun)]
			if (Array.isArray(value) && value.length > most && value !== old) found.push(noun)
		}
		for (const [key, { min, max, place }] of bounds) {
			const value = after.nouns.get(place.noun)
			if (value === before.nouns.get(place.noun)) continue
			const numbers = valuesAt(value, place.fields).flatMap(item => numberOf(item) ?? [])
			const sides = [...numbers.some(number => order(number, max) > 0) ? ['max' as const] : [], ...numbers.some(number => order(number, min) < 0) ? ['min' as const] : []]
			for (const side of sides) observer?.capped?.(key, side)
			if (sides.length > 0) found.push(key)
		}
		return found
	}

	// ---- 呼叫一個操作 ----
	type Made = Readonly<{ step: Step; to: State; label: Label; names: Renaming }>
	const call = function* (state: State, parts: OperationParts): Generator<Made> {
		const { operation } = parts
		const { subjects: touched, created: makes } = operationTouches(world, operation.id)
		// 碰到的主體都要已經存在；會建立的那一種不用。
		if ([...touched].some(subject => !makes.has(subject) && !parts.params.has(subject) && state.exists.get(subject) === false)) return
		for (const params of calls(state, parts, touched, makes)) yield* made(state, parts, params, makes)
	}
	const calls = function* (state: State, parts: OperationParts, touched: ReadonlySet<string>, makes: ReadonlyMap<string, unknown>): Generator<ReadonlyMap<string, unknown>> {
		const all = [...parts.params]
		const choose = function* (at: number, chosen: ReadonlyMap<string, unknown>): Generator<ReadonlyMap<string, unknown>> {
			const noun = all[at]
			if (noun === undefined) return yield chosen
			let options = (replaced?.(parts.operation.id, noun) ?? optionsFor(state, noun, chosen.values())).values
			if (touched.has(noun)) {
				const absent = options.includes(null) ? [null] : []
				// 主張說的那一種只看那一個；其他種的，沒有建立它的只能是已經有的那一個。
				if (about.has(noun)) options = [...absent, ...makes.has(noun) || state.exists.get(noun) !== false ? [asked.names.get(noun)] : []]
				else if (!makes.has(noun) && state.exists.get(noun) !== true) options = [...absent, ...state.exists.get(noun) === false ? [] : [state.exists.get(noun)]]
			}
			else if (unread(parts.operation.id, noun)) options = options.slice(-1)
			for (const value of options) yield* choose(at + 1, new Map([...chosen, [noun, value]]))
		}
		yield* choose(0, EMPTY)
	}
	const made = function* (state: State, parts: OperationParts, params: ReadonlyMap<string, unknown>, makes: ReadonlyMap<string, ReadonlySet<string>>, only?: ReadonlyMap<string, unknown>): Generator<Made> {
		const { operation } = parts
		const existing = (subject: string, value: unknown): boolean => {
			const known = state.exists.get(subject)
			return about.has(subject) ? known !== false && value === asked.names.get(subject) : known === true || known === value
		}
		/** 這次碰到的是新的那一個：屬於它的從一開始的值算（17 §1.2）。 */
		const fresh = new Set([...makes.keys()].filter(subject => !params.has(subject) || (params.get(subject) !== null && !existing(subject, params.get(subject)))))
		const now = momentOf(state)
		const moment: Moment = fresh.size === 0 ? now : {
			nouns: new Map([...now.nouns].map(([noun, value]) => {
				const subject = subjectOf(noun)
				if (subject === undefined || !fresh.has(subject) || state.exists.get(subject) === false) return [noun, value]
				return [noun, values.initial(noun) ?? UNKNOWN_VALUE]
			})),
			lifecycles: new Map([...now.lifecycles].map(([id, row]) => [id, fresh.has(lifecycleSubject(world, id) ?? '') ? 0 : row])),
		}
		const picks = (outcome: StoredOutcome): Picks => only ? { options: [{ values: only }], complete: true } : picksFor(state, operation.id, params, outcome, makes)
		for (const step of stepper({ operation: operation.id, moment, params, picks, exists: existing })) {
			const picked = step.picked
			const label: Label = { kind: 'call', operation: operation.id, outcome: step.outcome, params, picked }
			if (step.kind === 'lost') {
				yield { step, to: state, label, names: EMPTY }
				continue
			}
			const given = new Map([...params, ...picked])
			const born = step.created === undefined ? undefined : lifecycleSubject(world, step.created)
			/** 建立的是不是放進來的那一個。 */
			const ours = born !== undefined && state.exists.get(born) === false && (!about.has(born) || !named(born) || given.get(born) === asked.names.get(born))
			const discarded = (subject: string | undefined): boolean => subject !== undefined && fresh.has(subject) && !(born === subject && ours)
			const nouns = new Map(state.nouns)
			/** 沒有放進來的那一個主體用掉的名字：它叫什麼，和它的清單的識別值。 */
			const others: unknown[] = born !== undefined && !ours && named(born) ? [given.get(born)] : []
			for (const [noun, value] of step.nouns) {
				if (discarded(subjectOf(noun))) others.push(...identities.filter(place => place.noun === noun).flatMap(place => valuesAt(value, place.fields)))
				if (!nouns.has(noun) || discarded(subjectOf(noun))) continue
				nouns.set(noun, value)
				if (hasUnknown(value)) because(noun, step.why.get(noun) ?? [])
			}
			const at = new Map(state.lifecycles)
			for (const [id, row] of step.lifecycles) if (at.has(id) && !discarded(lifecycleSubject(world, id))) at.set(id, row)
			const exists = ours ? new Map([...state.exists, [born, about.has(born) || !named(born) ? true : given.get(born) ?? true]]) : state.exists
			const after: State = { exists, nouns, lifecycles: at, picked: pickedBy(state, parts, step.outcome, picked, others), happened: undefined }
			// 剛做的事是對誰做的（17 §2〔共識：D570 (6)〕）。
			const who = [...about].filter(subject => operationTouches(world, operation.id).subjects.has(subject)).map((subject): Happened['who'] => {
				const value = given.get(subject)
				if (makes.has(subject)) {
					if (born === subject) return ours ? 'this' : 'other'
					if (!named(subject)) return 'unclear'
					// 挑到的已經有了、換成別的結果：這裡只有主張說的那一個是已經有的。
					if (!params.has(subject)) return operation.outcomes.some(outcome => outcome.whenExists === step.outcome && outcome.choices?.some(choice => choice.noun === subject)) && state.exists.get(subject) !== false ? 'this' : 'unclear'
					return existing(subject, value) ? 'this' : 'unclear'
				}
				return named(subject) && params.has(subject) && (value === null || value === UNKNOWN_VALUE) ? 'unclear' : 'this'
			})
			const happened = conditions.happened({ operation: operation.id, outcome: step.outcome, given, who: who.includes('other') ? 'other' : who.includes('unclear') ? 'unclear' : 'this' }, { moment: momentOf(after), given: asked.given })
			const { state: to, names } = settle(happened ? { ...after, happened } : after)
			yield { step, to, label, names }
		}
	}
	const picksFor = (state: State, operation: string, params: ReadonlyMap<string, unknown>, outcome: StoredOutcome, makes: ReadonlyMap<string, unknown>): Picks => {
		let options: readonly Pick[] = [{ values: EMPTY }]
		let complete = true
		for (const { noun, fresh } of outcome.choices ?? []) {
			options = options.flatMap((option) => {
				const taken = [...params.values(), ...option.values.values()]
				const add = (value: unknown, doubts: readonly Reason[] = []): Pick => ({ values: new Map([...option.values, [noun, value]]), ...doubts.length + (option.doubts?.length ?? 0) > 0 ? { doubts: [...option.doubts ?? [], ...doubts] } : {} })
				const group = values.group(noun)
				// 主張說的那一種：只看挑到那一個的；它已經有了時，挑的是別的。
				const wanted = about.has(noun) && makes.has(noun) ? asked.names.get(noun) : undefined
				if (wanted !== undefined && (!fresh || (state.exists.get(noun) === false && (!group || typeof wanted !== 'string' || mayPick(state, noun, group, taken)(wanted))))) return [add(wanted)]
				if (fresh && group) return newNames(state, noun, group, taken).map(value => add(value))
				if (fresh) {
					// 值用得完的（或照數字試的）：哪些用過了、用完了沒有，等放好幾個主體時再做，先都不確定。
					complete = false
					return values.domain(noun).values.map(value => add(value, [{ code: 'fresh_not_exhausted', operation, outcome: outcome.id, noun }]))
				}
				const found = replaced?.(operation, noun) ?? optionsFor(state, noun, taken)
				complete &&= found.complete
				return found.values.map(value => add(value))
			})
		}
		// `fresh` 和同一個結果挑的其他值都不同，不看先後（17 §1.1）。
		const alone = (outcome.choices ?? []).filter(choice => choice.fresh).map(choice => choice.noun)
		return { options: options.filter(({ values: own }) => alone.every(noun => [...own].every(([other, value]) => other === noun || value !== own.get(noun)))), complete }
	}

	// ---- 環境事件、外面改的、沒有人做事 ----
	const event = (state: State, item: EnvironmentEvent): TransitionStep<State, Label> | undefined => {
		const touches = environmentTouches(world, item)
		if ([...touches.subjects].some(subject => state.exists.get(subject) === false)) return undefined
		const reach = reachOf(world, item.lifecycle)
		const row = state.lifecycles.get(item.lifecycle)
		const label: Label = { kind: 'event', lifecycle: item.lifecycle, event: item.event }
		const at = { lifecycle: item.lifecycle, event: item.event }
		if (!reach || typeof row !== 'number') return { label, lost: true, doubts: reasonsOf([{ code: 'spec_invalid', ...at }]) }
		if (firstUnavailable(reach, row, [item.event]) === 0) return undefined
		const view = { moment: momentOf(state), given: EMPTY }
		const doubts: Reason[] = item.text.map(rule => ({ code: 'outcome_undecided', ...at, rule }))
		if (touches.unclear.length > 0) doubts.push({ code: 'subject_unclear', ...at })
		for (const { table, guard } of guardsOfLifecycle(item.lifecycle, world).filter(found => found.event === item.event)) {
			const answer = evaluator.table(table, view)
			if (answer.status === 'decided') {
				const value = answer.then[guard.output]
				if (value === undefined || !guard.values.includes(value)) return undefined
			}
			else doubts.push(...answer.status === 'unknown' ? unknownReads(world, view, item.reads, { ...at, table: table.id }) : [{ code: 'outcome_undecided' as const, ...at, table: table.id }])
		}
		const [end] = fireEvents(reach, [row], [item.event])
		if (end === undefined) return { label, lost: true, doubts: reasonsOf([{ code: 'spec_invalid', ...at }]) }
		const to: State = { ...state, lifecycles: new Map([...state.lifecycles, [item.lifecycle, end]]), happened: undefined }
		return doubts.length > 0 ? { label, to, doubts: reasonsOf(distinctReasons(doubts)) } : { label, to }
	}
	const free = changing.filter(noun => outside(noun) === 'free')

	const operations = [...relevant.operations.keys()].flatMap(id => operationParts(world, id) ?? [])
	const watched = new Set<string>()
	const next = (state: State): TransitionMoves<State, Label> => {
		const key = keyOf(state)
		const first = !watched.has(key)
		watched.add(key)
		const steps: TransitionStep<State, Label>[] = []
		const omitted = new Set<string>()
		const blocked: Blocked[] = []
		const done: Taken[] = []
		for (const parts of operations) for (const { step, to, label } of call(state, parts)) {
			if (step.kind === 'lost') {
				if (first && step.outcome !== undefined) observer?.happened?.({ operation: parts.operation.id, outcome: step.outcome })
				steps.push({ label, lost: true, doubts: reasonsOf(distinctReasons([...step.doubts, ...step.reasons])) })
				continue
			}
			if (first) observer?.happened?.({ operation: parts.operation.id, outcome: step.outcome })
			const by = beyond(state, to)
			if (by.length > 0) {
				omitted.add(reasonText({ code: 'not_found_in_range', operation: parts.operation.id, outcome: step.outcome, nouns: [...by].sort() }))
				blocked.push({ operation: parts.operation.id, outcome: step.outcome, by, after: to })
				continue
			}
			if (first) done.push({ operation: parts.operation.id, outcome: step.outcome, key: keyOf(to) })
			steps.push(step.doubts.length > 0 ? { label, to, doubts: reasonsOf(step.doubts) } : { label, to })
		}
		for (const item of relevant.environment) {
			const step = event(state, item)
			if (!step) continue
			if (first) observer?.happened?.({ lifecycle: item.lifecycle, event: item.event })
			steps.push(step)
		}
		for (const noun of free) {
			const subject = subjectOf(noun)
			if (subject !== undefined && state.exists.get(subject) === false) continue
			for (const value of optionsFor(state, noun, []).values) {
				if (value === state.nouns.get(noun)) continue
				steps.push({ label: { kind: 'free', noun, value }, to: settle({ ...state, nouns: new Map([...state.nouns, [noun, value]]), happened: undefined }).state })
			}
		}
		if (state.happened) steps.push({ label: { kind: 'idle' }, to: { ...state, happened: undefined } })
		if (first) observer?.expanded?.(state, key, { to: steps.flatMap(step => step.lost ? [] : [keyOf(step.to)]), made: done, blocked })
		const [head, ...rest] = [...omitted].sort()
		return head === undefined ? { steps } : { steps, omitted: [head, ...rest] }
	}
	begin()

	const apply: Single['apply'] = (state, label) => {
		switch (label.kind) {
			case 'call': {
				const parts = operationParts(world, label.operation)!
				const { created: makes } = operationTouches(world, label.operation)
				return [...made(state, parts, label.params, makes, label.picked.size > 0 ? label.picked : undefined)].filter(({ step, label: own }) => step.kind === 'done' && own.kind === 'call' && own.outcome === label.outcome && textOf([...own.picked]) === textOf([...label.picked])).map(({ step, to, names }) => ({ step, to, names }))
			}
			case 'event': {
				const step = event(state, relevant.environment.find(item => item.lifecycle === label.lifecycle && item.event === label.event)!)
				return step && !step.lost ? [{ step: undefined, to: step.to, names: EMPTY }] : []
			}
			case 'free': {
				const { state: to, names } = settle({ ...state, nouns: new Map([...state.nouns, [label.noun, label.value]]), happened: undefined })
				return [{ step: undefined, to, names }]
			}
			default: return [{ step: undefined, to: { ...state, happened: undefined }, names: EMPTY }]
		}
	}
	return { system: { starts, next, key: keyOf }, momentOf, here, apply, origins, starts: starts.length, overflow }
}

/** 每一份清單的識別值放在哪裡，不管和主張有沒有關係（17 §1.1）。 */
const identitiesOf = (world: ExpressionWorld) => world.nouns().flatMap(({ id }) => ownerOf(world, id).kind === 'none' ? [] : placesIn(nounPlace(world, id)).filter(place => isIdentity(world, place)))
/** 一開始的資料裡的識別值：算以前挑過的。 */
export const datedNames = (world: ExpressionWorld, values: Values): ReadonlySet<unknown> => new Set(identitiesOf(world).flatMap(place => valuesAt(values.initial(place.noun), place.fields)))

export function reasonsOf(reasons: readonly Reason[]): TransitionReasons {
	const [first, ...rest] = [...new Set(reasons.map(reasonText))].sort()
	if (first === undefined) throw new Error('A doubtful step must say why (17 §5.6)')
	return [first, ...rest]
}

