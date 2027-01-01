import { UNKNOWN_VALUE, type ExpressionUnknown } from 'bedrock/expression'
import type { TransitionMoves, TransitionReasons, TransitionStart, TransitionStep, TransitionSystem } from 'bedrock/transitions'

import { guardsOfLifecycle } from '../examples-check'
import type { ExpressionWorld } from '../expression-world'
import { INITIAL_FIELD, OUTSIDE_FIELD } from '../noun-state'
import { mayLack } from '../noun-type'
import type { StoredOutcome } from '../operation'
import { fireEvents, firstUnavailable } from '../operation-lifecycle'
import type { ClaimConditions, Happened } from './conditions'
import type { Evaluator } from './evaluate'
import { isDecimal } from './links'
import { hasUnknown, reachOf, unknownReads, type Moment } from './moment'
import { nameKey, nameOf, normalise, textOf, type One, type Renaming } from './names'
import { numberOf, order, whole, type Rational } from './numbers'
import { operationParts, type EnvironmentEvent, type OperationParts } from './parts'
import { distinctReasons, reasonText, type Reason } from './reasons'
import { wordKind, type Relevant } from './relevant'
import { IN_MOMENT, type Call, type Pick, type Picks, type Step, type Stepper } from './step'
import { creatorsOf, environmentTouches, lifecycleSubject, operationTouches, ownerOf } from './subjects'
import type { Pool } from './pools'
import { nounPlace, type Place } from './terms'
import { textFormat } from './texts'
import { enumTexts, identitiesOf, valuesAt, wordKey, type Bounds, type Domain, type NameGroup, type Values } from './values'

/**
 * 一份規格的起點和下一步（17 §1.2、§1.3、§5.1〔共識：D554、D555〕），交給 `bedrock/transitions` 走。主張說的那一個主體一定放；別的主體（{@link Crowd}）做的事有關係時，有兩種放法：
 *
 * 1. **不放**：它們照樣做事，自己的資料和狀態是不知道，只留下改到共用資料的部分。
 * 2. **真的放好幾個**：存的是動過的那幾個。沒有操作建立的一開始就全部都在，還沒動過的都和一開始一樣，不用存；要動到第 N+1 個時和「建立第 N+1 個」一樣，是超出個數被擋下來的一步。
 *
 * 沒有關係的主體不放，只看有沒有；做到它們的步驟照樣算，所以走得到的都是真的走得到。
 */
export type Crowd = Readonly<{ kinds: ReadonlySet<string>; placed: boolean }>

export type State = Readonly<{
	/** 主體 → 有沒有了。主張沒有說到的那幾種，另外記它是哪一個。 */
	exists: ReadonlyMap<string, unknown>
	/** 會變的（和起點各不相同的）名詞；設定不在裡面。 */
	nouns: ReadonlyMap<string, unknown>
	lifecycles: ReadonlyMap<string, number | ExpressionUnknown>
	/** 主張說的那一個以外，放進來的主體；沒有真的放時是空的。 */
	others: ReadonlyMap<string, readonly One[]>
	/** 不會再被 `fresh` 挑到的值：它挑過的，和沒有放進來的主體用掉的，後來刪掉的也算。值用得完的照組記（{@link poolKey}），只擋同一組的。 */
	picked: readonly string[]
	/** 剛做的事符不符合主張的每一個 `happens`；沒有做事、或全部不符合時是 undefined。 */
	happened: Happened | undefined
}>

export type Label =
	/** `who` 是沒有用參數指出來的主體這次是哪一個。 */
	| Readonly<{ kind: 'call'; operation: string; outcome?: string | undefined; params: ReadonlyMap<string, unknown>; picked: ReadonlyMap<string, unknown>; who?: ReadonlyMap<string, unknown> | undefined }>
	| Readonly<{ kind: 'event'; lifecycle: string; event: string; who?: ReadonlyMap<string, unknown> | undefined }>
	| Readonly<{ kind: 'free'; noun: string; value: unknown }>
	| Readonly<{ kind: 'idle' }>

/** 一步是什麼：哪個操作的哪個結果，或哪個環境事件。 */
export type What = Readonly<{ operation: string; outcome: string }> | Readonly<{ lifecycle: string; event: string }>
/**
 * 因為範圍被擋下來的一步：超出的是哪幾份清單、哪幾個數（`placeKey`）、哪幾種主體的個數，做完各會是多少，和做完會變成怎樣。`doubts` 是這一步本來就只是可能做得到的原因。
 */
export type Blocked = Readonly<{ what: What; by: readonly string[]; reached: ReadonlyMap<string, readonly Rational[]>; after: State; doubts: readonly Reason[] }>

/** 做得成的一步：哪個操作的哪個結果，走到哪一個狀態。 */
export type Taken = Readonly<{ operation: string; outcome: string; key: string; /** 確定做得到。 */ sure: boolean }>

/** 走的時候順便看的東西；每個狀態只叫一次。 */
export type Observer = Readonly<{
	expanded?: (state: State, key: string, moves: Readonly<{ to: readonly string[]; /** 確定做得到的那幾步。 */ sure: readonly string[]; made: readonly Taken[]; blocked: readonly Blocked[] }>) => void
	/** 有一步因為這個數（`placeKey`）太大或太小被擋下來。 */
	capped?: (key: string, side: 'min' | 'max') => void
	/** `label` 是那一次給和挑了什麼；環境事件沒有。 */
	happened?: (what: What, label?: Label) => void
}>

/** 一組要問的：主張說的主體叫什麼，和 `for` 的值。 */
export type Asked = Readonly<{ names: ReadonlyMap<string, unknown>; given: ReadonlyMap<string, unknown> }>

export type System = Readonly<{
	system: TransitionSystem<State, Label>
	momentOf: (state: State) => Moment
	/** 放進來的每一個主體各看一次：主張說的那一個的時刻，和把它換成別的那一個的。 */
	moments: (state: State) => readonly Moment[]
	/** 主張說的主體都有了。 */
	here: (state: State) => boolean
	/** 一步做完、還沒有換名字的樣子；重放用。 */
	apply: (state: State, label: Label) => readonly Readonly<{ step: Step | undefined; to: State; names: Renaming }>[]
	/** 這一步確定會讓某個名詞不合型別（17 §5.4）；`label` 裡的名字要是真的名字。 */
	outside: (state: State, label: Label) => boolean
	/** 用 `fresh` 挑這個名詞時，它那一組的值（型別的每一個）是不是全部確定用過了（17 §5.1）。 */
	exhausted: (state: State, noun: string) => boolean
	/** 不知道的名詞為什麼不知道。 */
	origins: ReadonlyMap<string, readonly Reason[]>
	starts: number
	/** 起點太多，沒有列完。 */
	overflow: boolean
}>

export type SystemOptions = Readonly<{
	world: ExpressionWorld
	relevant: Relevant
	values: Values
	stepper: Stepper
	evaluator: Evaluator
	conditions: ClaimConditions
	/** 有關係的別的主體怎麼放。 */
	crowd: Crowd
	/** 每份清單最多幾筆，每一種主體最多幾個。 */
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

/** 這次碰到的是哪一個主體。 */
type Seat =
	/** 主張說的那一個，或不看是哪一個的那一種。 */
	| Readonly<{ at: 'here' }>
	/** 放進來的第幾個。 */
	| Readonly<{ at: 'other'; index: number }>
	/** 還沒有存的：這次要建立的，或一開始就有、還沒動過的。 */
	| Readonly<{ at: 'new'; one: One; doubts: readonly Reason[] }>
	/** 別的主體，資料不知道。 */
	| Readonly<{ at: 'unseen'; doubts: readonly Reason[] }>
	/** 選填的參數這次沒有給。 */
	| Readonly<{ at: 'none' }>
type Seats = ReadonlyMap<string, Seat>
const HERE: Seat = { at: 'here' }
const NONE: Seat = { at: 'none' }

export function stateSystem({ world, relevant, values, stepper, evaluator, conditions, crowd, rows, bounds, asked, unread, assume, given: replaced, plain, observer, maxStarts }: SystemOptions): System {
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
	/** 有關係、又不是主張說的那一個：另外放。 */
	const crowded = (subject: string): boolean => crowd.kinds.has(subject)
	/** 這種主體有一個放在 `exists`、`nouns`、`lifecycles`：主張說的，或沒有關係的。 */
	const single = (subject: string | undefined): boolean => subject === undefined || about.has(subject) || !crowded(subject)
	const kinds = [...crowd.kinds].sort()
	const nounsOf = new Map(kinds.map(kind => [kind, changing.filter(noun => subjectOf(noun) === kind)]))
	const base = { nouns: changing.filter(noun => single(subjectOf(noun))), lifecycles: lifecycles.filter(id => single(lifecycleSubject(world, id))) }
	const created = (subject: string): boolean => creatorsOf(world, subject).length > 0
	const named = (subject: string): boolean => world.noun(subject) !== undefined
	const outside = (noun: string): unknown => world.noun(noun)?.data[OUTSIDE_FIELD]
	const origins = new Map<string, readonly Reason[]>()
	const because = (noun: string, reasons: readonly Reason[]) => void origins.set(noun, distinctReasons([...origins.get(noun) ?? [], ...reasons]))

	const here = (state: State): boolean => [...about].every(subject => state.exists.get(subject) !== false)
	const momentOf = ({ nouns, lifecycles: at }: State): Moment => ({ nouns: constants.size > 0 ? new Map([...constants, ...nouns]) : nouns, lifecycles: at })
	/** 換成另一個主體的資料。 */
	const withOne = (moment: Moment, one: Omit<One, 'name'>): Moment => ({ nouns: new Map([...moment.nouns, ...one.nouns]), lifecycles: new Map([...moment.lifecycles, ...one.lifecycles]) })
	const moments = (state: State): readonly Moment[] => {
		const now = momentOf(state)
		return [now, ...[...state.others.values()].flat().map(one => withOne(now, one))]
	}

	// ---- 名字 ----
	/** 每一個主體存的這個名詞。 */
	const storedAt = (state: State, noun: string): readonly unknown[] => {
		const subject = subjectOf(noun)
		const others = subject === undefined ? [] : (state.others.get(subject) ?? []).map(one => one.nouns.get(noun))
		return [state.nouns.get(noun) ?? constants.get(noun), ...others]
	}
	const inState = (state: State, group: NameGroup): readonly string[] => {
		const found = new Set<string>()
		for (const place of group.stored) for (const stored of storedAt(state, place.noun)) for (const value of valuesAt(stored, place.fields)) for (const item of Array.isArray(value) ? value : [value]) if (typeof item === 'string') found.add(item)
		for (const [subject, value] of state.exists) if (typeof value === 'string' && values.group(subject) === group) found.add(value)
		for (const [subject, all] of state.others) if (values.group(subject) === group) for (const { name } of all) if (typeof name === 'string') found.add(name)
		return [...found].sort()
	}
	const fixed = (group: NameGroup): readonly string[] => [...asked.names, ...asked.given].filter(([noun, value]) => typeof value === 'string' && values.group(noun) === group).map(([, value]) => value as string)
	/** 這一組可以給的名字：寫出來的、現在有的、這次已經用過的，`fresh` 挑不到的（每一類一個，要合 `noun` 的型別），和一個全新的。 */
	const namesFor = (state: State, noun: string, group: NameGroup, taken: Iterable<unknown>): Readonly<{ known: readonly string[]; barred: readonly string[]; next: readonly string[] }> => {
		const own = [...taken].filter((item): item is string => typeof item === 'string' && (group.kinds.some(kind => kind.indexOf(item) !== undefined) || group.barred.some(values => values.includes(item))))
		const known = [...new Set([...group.reserved, ...fixed(group), ...inState(state, group), ...own])]
		const next = group.kinds.filter(kind => kind.fits(noun)).map((kind) => {
			let index = 0
			while (known.includes(kind.generic(index))) index++
			return kind.generic(index)
		})
		return { known: known.filter(value => values.fits(noun, value)), barred: group.barred.flatMap(own => own.find(value => !known.includes(value) && values.fits(noun, value)) ?? []), next }
	}
	const identities = identitiesOf(world)
	const enums = enumTexts(world)
	const wordOf = (noun: string, value: unknown) => values.word(world.noun(noun)?.type, value)
	const integerGroups = new Set(values.groups.filter(group => group.integers).map(group => String(group.index)))
	/** 挑過的名字（{@link nameKey}）照字面是哪一個；不屬於哪一組的是 enum，或照數字處理的整數。 */
	const pickedWord = (key: string): string => {
		const pooled = wordInPool(key)
		if (pooled !== undefined) return pooled
		const [group = ''] = key.split(' ')
		const name = nameOf(key)
		return group === '0' ? enums.has(name) ? wordKey('text', enums.get(name)!) : wordKey('integer', name) : wordKey(integerGroups.has(group) ? 'integer' : 'text', name)
	}
	/**
	 * `fresh` 挑得到這個名字（17 §1.1）：不是現在的識別值、一定不會挑到的（{@link Values.barred}）、以前挑過的、這次的參數。
	 * 存在別的地方、但不是上面這幾種的（傳進來記著的、刪掉的那一筆的），仍然挑得到；有關的名詞現在存著的另外看 {@link heldBy}。都照字面比，enum 和文字算同一種（D587 (1)）；`taken` 是這次的參數和挑的值。
	 */
	const mayPick = (state: State, noun: string, group: NameGroup | undefined, taken: ReadonlyMap<string, unknown>): (value: string) => boolean => {
		const present = new Set([...identities.flatMap(place => storedAt(state, place.noun).flatMap(value => valuesAt(value, place.fields).flatMap(item => values.word(place.type, item) ?? []))), ...[...state.others].filter(([subject]) => created(subject)).flatMap(([subject, all]) => all.flatMap(one => wordOf(subject, one.name) ?? [])), ...[...state.exists].filter(([subject, value]) => value !== false && created(subject)).flatMap(([subject, value]) => wordOf(subject, about.has(subject) ? asked.names.get(subject) : value) ?? []), ...[...taken].flatMap(([other, value]) => wordOf(other, value) ?? []), ...state.picked.map(pickedWord)])
		const written = new Set(values.written(noun))
		const barred = values.barred(noun)
		const kind = !group || group.integers ? 'integer' : 'text'
		return value => (!group?.reserved.includes(value) || written.has(value)) && !present.has(wordKey(kind, value)) && !barred.has(value)
	}
	/**
	 * 現在存著這個值、和 `fresh` 挑的有關、又不是識別欄位的名詞（D587 (13)）。照 (13) 挑不到；照 D585 (7)，`fixed` 的值有一種走得到就好，又要挑得到。兩種讀法的答案相反，所以當成不確定：不拿它說成立，也不拿它說不成立。
	 * 現在的值不知道時，是型別裡的任何一個（§1.5），可能剛好就是這一個，也不確定，識別欄位不知道時也一樣；沒有值的一定不是。
	 */
	const heldBy = (state: State, noun: string, value: unknown): readonly string[] => {
		const word = wordOf(noun, value)
		const kind = wordKind(world, world.noun(noun)?.type)
		const holds = (place: Place, same: (item: unknown) => boolean) => storedAt(state, place.noun).some(stored => valuesAt(stored, place.fields).some(same))
		const found = [...values.related(noun).filter(place => holds(place, item => item === UNKNOWN_VALUE || values.word(place.type, item) === word)), ...identities.filter(place => wordKind(world, place.type) === kind && holds(place, item => item === UNKNOWN_VALUE))]
		return [...new Set(found.map(place => place.noun))].sort()
	}
	/** 沒有放進來的主體可能存著的識別值，和有關的名詞的值（小數不在名字的組裡，另外看）：別的名字挑不挑得到就不一定。沒有組的是照數字處理的整數，放整數的都算。 */
	const hidden = (noun: string, group: NameGroup | undefined): readonly string[] => crowd.placed ? [] : [...new Set([...identities, ...values.related(noun)].filter(place => (!group ? wordKind(world, place.type) === 'integer' : group.stored.some(item => item.noun === place.noun && textOf(item.fields) === textOf(place.fields)) || values.clashes(place, group) || isDecimal(world, place.type)) && crowded(subjectOf(place.noun) ?? '')).map(place => place.noun))].sort()
	/** 哪些名詞讓這個值挑不挑得到不一定。 */
	const doubtful = (state: State, noun: string, group: NameGroup | undefined, value: unknown): readonly string[] => [...new Set([...hidden(noun, group), ...heldBy(state, noun, value)])]
	/** `fresh` 可以挑的名字：現在有的、`for` 的值和寫出來的編號裡挑得到的，和一個全新的。 */
	const newNames = (state: State, noun: string, group: NameGroup, taken: ReadonlyMap<string, unknown>): readonly Readonly<{ value: string; unsure: readonly string[] }>[] => {
		const { known, next } = namesFor(state, noun, group, taken.values())
		return [...known.filter(mayPick(state, noun, group, taken)).map(value => ({ value, unsure: doubtful(state, noun, group, value) })), ...next.map(value => ({ value, unsure: [] }))]
	}
	// ---- 值用得完的 `fresh`（17 §1.1〔共識：D556〕） ----
	/** 這一組的值：現在的資料裡的、由操作建立的主體的名字、以前挑過的。`unclear` 是哪些名詞現在的值看不到、不知道，可能是組裡的任何一個。 */
	const usedIn = (state: State, pool: Pool): Readonly<{ used: ReadonlySet<string>; unclear: readonly string[] }> => {
		const used = new Set<string>()
		const unclear = new Set<string>()
		const use = (place: Place, stored: unknown) => {
			for (const value of valuesAt(stored, place.fields).flatMap(item => Array.isArray(item) ? item : [item])) {
				const key = values.spentKey(place.type, value)
				if (key !== undefined) used.add(key)
				else if (value === UNKNOWN_VALUE) unclear.add(place.noun)
			}
		}
		for (const place of pool.stored) {
			const { noun } = place
			const subject = subjectOf(noun)
			// 主體還沒有建立時，它的名詞還不是資料。
			if (single(subject) && (subject === undefined || state.exists.get(subject) !== false)) use(place, state.nouns.has(noun) ? state.nouns.get(noun) : constants.has(noun) ? constants.get(noun) : UNKNOWN_VALUE)
			if (subject === undefined || !crowded(subject)) continue
			if (!crowd.placed) unclear.add(noun)
			for (const one of state.others.get(subject) ?? []) use(place, one.nouns.has(noun) ? one.nouns.get(noun) : constants.has(noun) ? constants.get(noun) : UNKNOWN_VALUE)
			// 沒有動過的每一個都還是一開始的值。
			if (crowd.placed && !created(subject) && namesLeft(state, subject).length > 0) use(place, outside(noun) === 'free' ? UNKNOWN_VALUE : values.initial(noun) ?? (Object.hasOwn(world.noun(noun)!.data, INITIAL_FIELD) ? null : UNKNOWN_VALUE))
		}
		for (const subject of pool.subjects) {
			const type = world.noun(subject)?.type
			const exists = state.exists.get(subject)
			const names = [...exists === undefined || exists === false ? [] : [about.has(subject) ? asked.names.get(subject) : exists], ...(state.others.get(subject) ?? []).map(one => one.name)]
			for (const name of names) {
				const key = values.spentKey(type, name)
				if (key === undefined) unclear.add(subject)
				else used.add(key)
			}
		}
		const own = poolKey(pool, '')
		for (const key of state.picked) if (key.startsWith(own)) used.add(key.slice(own.length))
		return { used, unclear: [...unclear].sort() }
	}
	const exhausted: System['exhausted'] = (state, noun) => {
		const pool = values.pool(noun)
		const every = values.everyKey(noun)
		if (!pool || !every) return false
		const { used } = usedIn(state, pool)
		return every.every(key => used.has(key))
	}
	/** `fresh` 挑不挑得到這個值：挑不到是 undefined，不一定時是讓它不一定的名詞。`taken` 是這次的參數和挑的值。 */
	const freshAt = (state: State, noun: string, taken: ReadonlyMap<string, unknown>): (value: unknown) => readonly string[] | undefined => {
		const pool = values.pool(noun)
		const group = values.group(noun)
		const type = world.noun(noun)?.type
		if (!pool) {
			const may = mayPick(state, noun, group, taken)
			return value => typeof value === 'string' && may(value) ? doubtful(state, noun, group, value) : undefined
		}
		const { used, unclear } = usedIn(state, pool)
		const beside = [...taken].filter(([other, value]) => other !== noun && pool.has(other) && value !== null)
		const now = new Set(beside.flatMap(([other, value]) => values.spentKey(world.noun(other)?.type, value) ?? []))
		const unsure = [...new Set([...unclear, ...beside.filter(([, value]) => value === UNKNOWN_VALUE).map(([other]) => other)])].sort()
		return (value) => {
			const key = values.spentKey(type, value)
			if (key === undefined) return value === UNKNOWN_VALUE ? [noun] : undefined
			return used.has(key) || now.has(key) ? undefined : unsure
		}
	}
	/** `fresh` 可以挑的值；`complete` 是型別的每一個都看了。 */
	const freshPicks = (state: State, noun: string, taken: ReadonlyMap<string, unknown>): Readonly<{ values: readonly Readonly<{ value: unknown; unsure: readonly string[] }>[]; complete: boolean }> => {
		const group = values.group(noun)
		if (group) return { values: newNames(state, noun, group, taken), complete: true }
		const at = freshAt(state, noun, taken)
		const pool = values.pool(noun)
		const complete = pool !== undefined && values.domain(noun).complete
		// 沒有全部試的，挑了很多次之後當成試的值用完：用過的是哪幾個每一種都要分開走。
		const before = complete ? 0 : state.picked.filter(key => pool ? key.startsWith(poolKey(pool, '')) : wordInPool(key) === undefined && values.groups.every(item => !key.startsWith(nameKey(item, '')))).length
		if (before >= mostPicks(values.domain(noun).values.length)) return { values: [], complete }
		return { values: values.domain(noun).values.flatMap((value) => {
			const unsure = at(value)
			return unsure === undefined ? [] : [{ value, unsure }]
		}), complete }
	}
	const pickedBy = (state: State, { outcomes }: OperationParts, outcome: string | undefined, picked: ReadonlyMap<string, unknown>, others: readonly (readonly [place: Place, value: unknown])[]): readonly string[] => {
		const found = (outcomes.find(item => item.outcome.id === outcome)?.outcome.choices ?? []).flatMap(({ noun, fresh }) => fresh ? [[nounPlace(world, noun), picked.get(noun)] as const] : [])
		const names = [...found, ...others].flatMap(([place, value]) => {
			const pool = values.pool(place)
			const key = pool && values.spentKey(place.type, value)
			return key !== undefined ? [poolKey(pool!, key)] : typeof value !== 'string' ? [] : [textFormat(world, place.type) && !values.group(place) ? `${LOOSE}${values.word(place.type, value)}` : nameKey(values.group(place), value)]
		})
		return names.length === 0 ? state.picked : [...new Set([...state.picked, ...names])].sort()
	}
	/**
	 * 一個值可以給哪些。`fresh` 挑不到的，只有挑不到會少掉一條要有的路時（`relevant.ts` 的 `spent`）才試：不然換成一個全新的名字，做得到的事只會更多。`for` 和主張說的主體不能換，在 `asked` 裡另外試。
	 */
	const optionsFor = (state: State, noun: string, taken: Iterable<unknown>): Readonly<{ values: readonly unknown[]; complete: boolean }> => {
		const type = world.noun(noun)?.type
		const absent = type && mayLack(type) ? [null] : []
		const group = values.group(noun)
		if (!group || type?.type === 'set') return values.domain(noun)
		const { known, barred, next } = namesFor(state, noun, group, taken)
		const more = values.spent.has(group.integers ? 'integer' : 'text') ? barred : []
		return { values: [...absent, ...known.filter(value => !group.reserved.includes(value) || values.written(noun).includes(value)), ...more, ...next], complete: values.tried(noun) }
	}

	// ---- 起點 ----
	let overflow = false
	const starts: TransitionStart<State>[] = []
	const begin = () => {
		const empty: State = { exists: new Map(subjects.filter(single).map(subject => [subject, !created(subject)])), nouns: EMPTY, lifecycles: new Map(base.lifecycles.map(id => [id, 0])), others: new Map(crowd.placed ? kinds.map(kind => [kind, []]) : []), picked: [], happened: undefined }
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
		for (const subject of subjects) if (!about.has(subject) && !crowded(subject) && !created(subject) && named(subject) && placed.has(subject)) grow(state => optionsFor(state, subject, []).values.filter(value => value !== null).map(value => ({ state: { ...state, exists: new Map([...state.exists, [subject, value]]) } })))
		for (const noun of base.nouns) {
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
		const { exists, nouns, picked, others, names } = normalise(world, values, state)
		return { state: { ...state, exists, nouns, picked, others }, names }
	}
	const keyOf = ({ exists, nouns, lifecycles: at, picked, others, happened }: State): string => textOf([[...exists.values()], picked, base.nouns.map(noun => nouns.get(noun)), base.lifecycles.map(id => at.get(id)), kinds.map(kind => (others.get(kind) ?? []).map(one => [one.name, nounsOf.get(kind)!.map(noun => one.nouns.get(noun)), [...one.lifecycles.values()]])), happened ? [happened.truths, happened.unclear] : null])

	/** 每一種主體現在放了幾個；主張說的那一個一直算。 */
	const sizeOf = ({ others }: State, kind: string): number => (others.get(kind)?.length ?? 0) + (about.has(kind) ? 1 : 0)
	/** 做完之後超出範圍的清單、數字和主體個數，各會是多少。 */
	const beyond = (before: State, after: State, written: readonly (readonly [noun: string, value: unknown])[]): ReadonlyMap<string, readonly Rational[]> => {
		const found = new Map<string, readonly Rational[]>()
		const put = (key: string, reached: readonly Rational[]) => void found.set(key, [...found.get(key) ?? [], ...reached])
		for (const [changed, value] of written) {
			const most = rows.get(changed)
			if (most !== undefined && Array.isArray(value) && value.length > most) put(changed, [whole(value.length)])
			for (const [key, { min, max, place }] of bounds) {
				if (place.noun !== changed) continue
				const numbers = valuesAt(value, place.fields).flatMap(item => numberOf(item) ?? [])
				const sides = [...numbers.some(number => order(number, max) > 0) ? ['max' as const] : [], ...numbers.some(number => order(number, min) < 0) ? ['min' as const] : []]
				for (const side of sides) observer?.capped?.(key, side)
				if (sides.length > 0) put(key, numbers)
			}
		}
		if (crowd.placed) for (const kind of kinds) if (sizeOf(after, kind) > Math.max(sizeOf(before, kind), rows.get(kind) ?? Number.POSITIVE_INFINITY)) put(kind, [whole(sizeOf(after, kind))])
		return found
	}

	// ---- 碰到的是哪一個主體 ----
	/** 還沒有存的一個主體，一開始有哪幾種可能（17 §1.2）；`made` 是這次才建立的。 */
	const untouched = (state: State, subject: string, made: boolean, name: unknown): readonly Extract<Seat, { at: 'new' }>[] => {
		let found: readonly Readonly<{ nouns: ReadonlyMap<string, unknown>; doubts: readonly Reason[] }>[] = [{ nouns: EMPTY, doubts: [] }]
		for (const noun of changing.filter(item => subjectOf(item) === subject)) {
			const initial = values.initial(noun)
			const guess: Reason = { code: 'start_guessed', noun }
			const moves = outside(noun) !== undefined
			const each = (options: readonly unknown[], doubts: readonly Reason[] = []) => void (found = found.flatMap(item => options.map(value => ({ nouns: new Map([...item.nouns, [noun, value]]), doubts: [...item.doubts, ...doubts] }))))
			// 已經在的那一個，外面隨時可能改過 `free` 的。
			if (initial !== undefined && (made || outside(noun) !== 'free')) each([initial])
			else if (!crowd.placed || !crowded(subject)) each([UNKNOWN_VALUE])
			else if (moves) each(optionsFor(state, noun, []).values)
			else if (made) {
				because(noun, [guess])
				each([UNKNOWN_VALUE])
			}
			else if (world.noun(noun)?.type?.type === 'list') each([[]], [guess])
			else each(optionsFor(state, noun, []).values, [guess])
		}
		const at = new Map(lifecycles.filter(id => lifecycleSubject(world, id) === subject).map(id => [id, 0]))
		return found.map(({ nouns, doubts }) => ({ at: 'new', one: { name, nouns, lifecycles: at }, doubts }))
	}
	/** 和沒動過的一樣，不用存；`free` 的隨時可能是別的值，不看。 */
	const isUntouched = (kind: string, { nouns, lifecycles: at }: One): boolean => !created(kind) && [...at.values()].every(row => row === 0) && nounsOf.get(kind)!.every((noun) => {
		const initial = values.initial(noun)
		return outside(noun) === 'free' || (initial !== undefined && textOf(initial) === textOf(nouns.get(noun)))
	})
	/** 這種主體除了主張說的、已經放進來的，還有哪些名字；沒有用名詞指出來的，要多少個就有多少個。 */
	const namesLeft = (state: State, subject: string): readonly unknown[] => {
		if (!named(subject)) return [undefined]
		const used = new Set([about.has(subject) ? asked.names.get(subject) : undefined, ...(state.others.get(subject) ?? []).map(one => one.name)])
		return optionsFor(state, subject, []).values.filter(value => value !== null && !used.has(value))
	}
	/** 可能碰到哪幾個。`given` 是參數（或重放時指明的）；沒有指出是哪一個的，每一個都可能。 */
	const seatsFor = (state: State, subject: string, makes: boolean, given: ReadonlyMap<string, unknown>): readonly Seat[] => {
		const isGiven = given.has(subject)
		const value = given.get(subject)
		if (isGiven && value === null) return [NONE]
		const known = state.exists.get(subject)
		const exists = single(subject) && known !== false
		if (!crowded(subject)) {
			const matches = !isGiven || (about.has(subject) ? value === asked.names.get(subject) : !exists || known === true || known === value)
			if (!makes) return exists ? [HERE] : []
			return matches && (isGiven || !exists) ? [HERE] : untouched(state, subject, true, value)
		}
		const mine = about.has(subject) && (!isGiven || value === asked.names.get(subject))
		if (isGiven && mine) return makes || exists ? [HERE] : []
		const here: readonly Seat[] = mine && (makes ? !exists : exists) ? [HERE] : []
		if (!crowd.placed) {
			const doubts: readonly Reason[] = created(subject) ? [{ code: 'value_unknown', nouns: [subject] }] : []
			if (makes) return isGiven ? [{ at: 'unseen', doubts }, ...untouched(state, subject, true, value).map(seat => ({ ...seat, doubts: [...seat.doubts, ...doubts] }))] : [...here, ...untouched(state, subject, true, undefined)]
			return isGiven || namesLeft(state, subject).length > 0 ? [...here, { at: 'unseen', doubts }] : here
		}
		const stored = state.others.get(subject)!
		if (isGiven) {
			const index = stored.findIndex(one => one.name === value)
			return index >= 0 ? [{ at: 'other', index }] : makes || !created(subject) ? untouched(state, subject, makes, value) : []
		}
		if (makes) return [...here, ...untouched(state, subject, true, undefined)]
		return [...here, ...stored.map((_, index): Seat => ({ at: 'other', index })), ...created(subject) ? [] : namesLeft(state, subject).flatMap(name => untouched(state, subject, false, name))]
	}
	/** 每一種碰到的主體各選一個，全部配過。 */
	const pairs = (state: State, touched: Iterable<string>, makes: ReadonlyMap<string, unknown>, given: ReadonlyMap<string, unknown>): readonly Seats[] => {
		let found: readonly Seats[] = [new Map()]
		for (const subject of touched) {
			const seats = seatsFor(state, subject, makes.has(subject), given)
			found = found.flatMap(chosen => seats.map(seat => new Map([...chosen, [subject, seat]])))
		}
		return found
	}
	const nameAt = (state: State, subject: string, seat: Seat): unknown => seat.at === 'here' ? about.has(subject) ? asked.names.get(subject) : state.exists.get(subject) : seat.at === 'other' ? state.others.get(subject)![seat.index]!.name : seat.at === 'new' ? seat.one.name : undefined
	/** 沒有用參數指出來、又有名字的，這次是哪一個。 */
	const whoOf = (state: State, seats: Seats, makes: ReadonlyMap<string, unknown>, params: ReadonlyMap<string, unknown>): ReadonlyMap<string, unknown> | undefined => {
		const found = [...seats].filter(([subject]) => crowd.placed && crowded(subject) && named(subject) && !makes.has(subject) && !params.has(subject)).map(([subject, seat]) => [subject, nameAt(state, subject, seat)] as const)
		return found.length > 0 ? new Map(found) : undefined
	}
	const doubtsOf = (seats: Seats): readonly Reason[] => [...seats.values()].flatMap(seat => seat.at === 'new' || seat.at === 'unseen' ? seat.doubts : [])
	/** 這次看得到的時刻：碰到的那幾個主體的資料。 */
	const momentAt = (state: State, seats: Seats): Moment => {
		let moment = momentOf(state)
		for (const [subject, seat] of seats) {
			if (seat.at === 'other') moment = withOne(moment, state.others.get(subject)![seat.index]!)
			else if (seat.at === 'new') moment = withOne(moment, seat.one)
			else if (seat.at === 'unseen') moment = withOne(moment, { nouns: new Map(changing.filter(noun => subjectOf(noun) === subject).map(noun => [noun, UNKNOWN_VALUE])), lifecycles: new Map(lifecycles.filter(id => lifecycleSubject(world, id) === subject).map(id => [id, UNKNOWN_VALUE])) })
		}
		return moment
	}
	/** 做完之後：改到的寫回碰到的那一個。`born` 是這次建立的那一種，和它叫什麼；不存的那幾個主體改到的丟掉。 */
	const write = (state: State, seats: Seats, changed: Readonly<{ nouns: ReadonlyMap<string, unknown>; lifecycles: ReadonlyMap<string, number | ExpressionUnknown> }>, makes: ReadonlyMap<string, unknown>, born?: Readonly<{ subject: string; name: unknown }>): Readonly<{ state: State; written: readonly (readonly [string, unknown])[]; dropped: readonly (readonly [string, unknown])[] }> => {
		const nouns = new Map(state.nouns)
		const at = new Map(state.lifecycles)
		const others = new Map(state.others)
		const ones = new Map<string, One>()
		for (const [subject, seat] of seats) {
			if (seat.at === 'other') ones.set(subject, state.others.get(subject)![seat.index]!)
			else if (seat.at === 'new' && crowd.placed && crowded(subject) && (!makes.has(subject) || born?.subject === subject)) ones.set(subject, born?.subject === subject ? { ...seat.one, name: born.name } : seat.one)
		}
		const written: (readonly [string, unknown])[] = []
		const dropped: (readonly [string, unknown])[] = []
		for (const [noun, value] of changed.nouns) {
			const subject = subjectOf(noun)
			const one = subject === undefined ? undefined : ones.get(subject)
			if (one) {
				if (!one.nouns.has(noun)) continue
				ones.set(subject!, { ...one, nouns: new Map([...one.nouns, [noun, value]]) })
			}
			else if (subject !== undefined && (seats.get(subject)?.at ?? 'here') !== 'here') {
				dropped.push([noun, value])
				continue
			}
			else if (nouns.has(noun)) nouns.set(noun, value)
			else continue
			written.push([noun, value])
		}
		for (const [id, row] of changed.lifecycles) {
			const subject = lifecycleSubject(world, id)
			const one = subject === undefined ? undefined : ones.get(subject)
			if (one?.lifecycles.has(id)) ones.set(subject!, { ...one, lifecycles: new Map([...one.lifecycles, [id, row]]) })
			else if (!one && at.has(id) && (subject === undefined || (seats.get(subject)?.at ?? 'here') === 'here')) at.set(id, row)
		}
		for (const [subject, one] of ones) {
			const seat = seats.get(subject)!
			const stored = state.others.get(subject)!
			const next = seat.at === 'other' ? stored.map((old, index) => index === seat.index ? one : old) : [...stored, one]
			others.set(subject, next.filter(item => item !== one || !isUntouched(subject, one)))
		}
		return { state: { ...state, nouns, lifecycles: at, others, happened: undefined }, written, dropped }
	}

	// ---- 呼叫一個操作 ----
	type Made = Readonly<{ step: Step; to: State; label: Label; names: Renaming; beyond: ReadonlyMap<string, readonly Rational[]> }>
	const NOTHING_BEYOND: Made['beyond'] = new Map()
	const call = function* (state: State, parts: OperationParts): Generator<Made> {
		const { subjects: touched, created: makes } = operationTouches(world, parts.operation.id)
		for (const params of calls(state, parts, touched, makes)) yield* made(state, parts, params)
	}
	const calls = function* (state: State, parts: OperationParts, touched: ReadonlySet<string>, makes: ReadonlyMap<string, unknown>): Generator<ReadonlyMap<string, unknown>> {
		const all = [...parts.params]
		const choose = function* (at: number, chosen: ReadonlyMap<string, unknown>): Generator<ReadonlyMap<string, unknown>> {
			const noun = all[at]
			if (noun === undefined) return yield chosen
			let options = (touched.has(noun) && crowded(noun) ? undefined : replaced?.(parts.operation.id, noun))?.values ?? optionsFor(state, noun, chosen.values()).values
			if (touched.has(noun)) {
				const absent = options.includes(null) ? [null] : []
				if (crowded(noun)) options = [...new Set([...options, ...about.has(noun) ? [asked.names.get(noun)] : [], ...(state.others.get(noun) ?? []).map(one => one.name)])]
				// 主張說的那一種只看那一個；其他種的，沒有建立它的只能是已經有的那一個。
				else if (about.has(noun)) options = [...absent, ...makes.has(noun) || state.exists.get(noun) !== false ? [asked.names.get(noun)] : []]
				else if (!makes.has(noun) && state.exists.get(noun) !== true) options = [...absent, ...state.exists.get(noun) === false ? [] : [state.exists.get(noun)]]
			}
			else if (unread(parts.operation.id, noun)) options = options.slice(-1)
			for (const value of options) yield* choose(at + 1, new Map([...chosen, [noun, value]]))
		}
		yield* choose(0, EMPTY)
	}
	const made = function* (state: State, parts: OperationParts, params: ReadonlyMap<string, unknown>, only?: Readonly<{ picked: ReadonlyMap<string, unknown> | undefined; who: ReadonlyMap<string, unknown> }>): Generator<Made> {
		const { subjects: touched, created: makes } = operationTouches(world, parts.operation.id)
		const all = pairs(state, touched, makes, only ? new Map([...only.who, ...params]) : params)
		// 碰到的是哪一個由挑的值決定時，每一個各看一次：別的挑得到，就不是挑不到。
		const byPick = all.length > 1 && parts.outcomes.some(({ outcome }) => outcome.choices?.some(choice => touched.has(choice.noun)))
		if (!byPick) {
			for (const seats of all) yield* taken(state, parts, params, seats, makes, only?.picked)
			return
		}
		const found = all.flatMap(seats => [...taken(state, parts, params, seats, makes, only?.picked)])
		const possible = new Set(found.flatMap(({ step }) => step.kind === 'done' && step.doubts.length === 0 && (step.picked.size > 0 || step.taken !== undefined) ? [step.picked.size > 0 ? step.outcome : parts.outcomes.find(({ outcome }) => outcome.whenExists === step.outcome)?.outcome.id] : []))
		yield* found.filter(({ step }) => !(step.kind === 'lost' && step.reasons.every(reason => reason.code === 'choice_impossible') && possible.has(step.outcome)))
	}
	const taken = function* (state: State, parts: OperationParts, params: ReadonlyMap<string, unknown>, seats: Seats, makes: ReadonlyMap<string, ReadonlySet<string>>, only: ReadonlyMap<string, unknown> | undefined): Generator<Made> {
		const { operation } = parts
		const unsure = doubtsOf(seats)
		const who = whoOf(state, seats, makes, params)
		const picks = (outcome: StoredOutcome): Picks => {
			if (!only) return picksFor(state, operation.id, params, outcome, makes, seats)
			return { options: [...only].every(([noun, value]) => fits(state, noun, makes, seats.get(noun), value)) ? [{ values: only }] : [], complete: true }
		}
		const how: Omit<Call, 'picks'> = {
			operation: operation.id, moment: momentAt(state, seats), params,
			exists: (subject, value) => {
				const seat = seats.get(subject)
				if (params.has(subject)) return seat?.at === 'other' || seat?.at === 'unseen' || (seat?.at === 'here' && state.exists.get(subject) !== false)
				if (about.has(subject) ? value === asked.names.get(subject) : single(subject)) return state.exists.get(subject) === true || (state.exists.get(subject) === value && value !== false)
				if (!crowded(subject)) return false
				if (crowd.placed) return state.others.get(subject)!.some(one => one.name === value)
				// `fresh` 挑的一定沒有。
				return parts.outcomes.some(({ outcome }) => makes.get(subject)?.has(outcome.id) && outcome.choices?.some(choice => choice.noun === subject && !choice.fresh)) ? 'unknown' : false
			},
			others: (noun, subject) => othersOf(state, seats, noun, subject),
		}
		/** 主張說的那一個挑不到、換成別的就挑得到：這次建立的是別的那一個，不是挑不到。 */
		const byOthers = (step: Step): Step | undefined => {
			if (only || step.kind !== 'lost' || !step.reasons.every(reason => reason.code === 'choice_impossible')) return step
			const wanted = parts.outcomes.find(({ outcome }) => outcome.id === step.outcome)?.outcome.choices?.flatMap((choice) => {
				const name = wantedAt(state, choice, makes, seats)
				return name === undefined ? [] : [[choice.noun, name] as const]
			}) ?? []
			if (wanted.length === 0) return step
			const all = stepper({ ...how, picks: outcome => picksFor(state, operation.id, params, outcome, makes, seats, true) })
			if (all.some(item => item.kind === 'done' && item.doubts.length === 0 && wanted.some(([noun, name]) => item.picked.has(noun) && item.picked.get(noun) !== name))) return undefined
			return all.find(item => item.kind === 'lost' && item.outcome === step.outcome) ?? step
		}
		for (const first of stepper({ ...how, picks })) {
			const own = byOthers(first)
			if (!own) continue
			const step = unsure.length > 0 ? { ...own, doubts: distinctReasons([...own.doubts, ...unsure]) } : own
			const picked = step.picked
			const label: Label = { kind: 'call', operation: operation.id, outcome: step.outcome, params, picked, ...who ? { who } : {} }
			if (step.kind === 'lost') {
				yield { step, to: state, label, names: EMPTY, beyond: NOTHING_BEYOND }
				continue
			}
			const given = new Map([...params, ...picked])
			const born = step.created === undefined ? undefined : lifecycleSubject(world, step.created)
			/** 建立的是不是主張說的（或不看是哪一個的）那一個。 */
			const ours = born !== undefined && seats.get(born)?.at === 'here' && state.exists.get(born) === false
			const { state: done, written, dropped } = write(state, seats, step, makes, born === undefined ? undefined : { subject: born, name: named(born) ? given.get(born) : undefined })
			for (const [noun, value] of written) if (hasUnknown(value)) because(noun, step.why.get(noun) ?? [])
			/** 沒有放進來的那一個主體用掉的名字：它叫什麼，和它的清單的識別值。 */
			const used = [...born !== undefined && !ours && named(born) && !(crowd.placed && crowded(born)) ? [[nounPlace(world, born), given.get(born)] as const] : [], ...dropped.flatMap(([noun, value]) => identities.filter(place => place.noun === noun && !values.pool(place)).flatMap(place => valuesAt(value, place.fields).map(item => [place, item] as const)))]
			const exists = ours ? new Map([...state.exists, [born, about.has(born) || !named(born) ? true : given.get(born) ?? true]]) : state.exists
			const after: State = { ...done, exists, picked: pickedBy(state, parts, step.outcome, picked, used) }
			// 剛做的事是對誰做的（17 §2〔共識：D570 (6)〕）。
			const whose = [...about].filter(subject => seats.has(subject)).map((subject): Happened['who'] => {
				const seat = seats.get(subject)!
				if (born === subject) return ours ? 'this' : 'other'
				if (step.taken !== undefined && makes.has(subject)) return step.taken === asked.names.get(subject) ? 'this' : 'other'
				if (seat.at === 'other' || seat.at === 'unseen') return 'other'
				if (seat.at === 'none' || given.get(subject) === UNKNOWN_VALUE) return 'unclear'
				// 這次要建立而沒有建立的：指名是別的那一個時，和主張說的那一個無關。
				if (seat.at === 'new') return params.has(subject) || !makes.has(subject) ? 'other' : 'unclear'
				return makes.has(subject) && state.exists.get(subject) === false ? 'unclear' : 'this'
			})
			const happened = conditions.happened({ operation: operation.id, outcome: step.outcome, given, who: whose.includes('other') ? 'other' : whose.includes('unclear') ? 'unclear' : 'this' }, { moment: momentOf(after), given: asked.given })
			const { state: to, names } = settle(happened ? { ...after, happened } : after)
			yield { step, to, label, names, beyond: beyond(state, after, written) }
		}
	}
	/** 除了碰到的那一個（`subject` 是 null 時沒有），每一個主體存的這個名詞；列不齊時是 undefined（D573 (2)）。 */
	const othersOf = (state: State, seats: Seats, noun: string, subject: unknown): readonly unknown[] | undefined => {
		const kind = subjectOf(noun)
		if (kind === undefined || !crowd.placed || !crowded(kind) || !changing.includes(noun)) return undefined
		const seat = subject === null ? undefined : seats.get(kind)
		if (subject === IN_MOMENT && seat === undefined) return undefined
		const found: unknown[] = state.others.get(kind)!.filter((_, index) => !(seat?.at === 'other' && seat.index === index)).map(one => one.nouns.get(noun))
		if (about.has(kind) && state.exists.get(kind) !== false && seat?.at !== 'here') found.push(state.nouns.get(noun))
		if (created(kind) || namesLeft(state, kind).length === 0) return found
		// 還有沒動過的。
		const initial = values.initial(noun)
		return initial === undefined || outside(noun) === 'free' ? undefined : [...found, initial]
	}
	/** 挑的值和碰到的那一個對得上：碰到已經有的就是挑它；主張說的那一個還沒有時，建立的是它還是別的，各看各的。 */
	const fits = (state: State, noun: string, makes: ReadonlyMap<string, unknown>, seat: Seat | undefined, value: unknown): boolean => {
		if (!seat || seat.at === 'none') return true
		const mine = about.has(noun) && value === asked.names.get(noun)
		if (makes.has(noun)) return !about.has(noun) || state.exists.get(noun) !== false || (seat.at === 'here') === mine
		if (seat.at === 'unseen') return value !== null && !mine
		const name = nameAt(state, noun, seat)
		return value === name || (name === true && value !== null)
	}
	/** 主張說的那一種，別的又沒有關係時，只看挑到它的；`fresh` 在它已經有了之後，挑的是別的。 */
	const wantedAt = (state: State, { noun, fresh }: NonNullable<StoredOutcome['choices']>[number], makes: ReadonlyMap<string, unknown>, seats: Seats): unknown => about.has(noun) && makes.has(noun) && (!fresh || state.exists.get(noun) === false) && (!crowded(noun) || seats.get(noun)?.at === 'here') ? asked.names.get(noun) : undefined
	/** `anyone` 時主張說的那一種也看挑到別的：只問挑不挑得到。 */
	const picksFor = (state: State, operation: string, params: ReadonlyMap<string, unknown>, outcome: StoredOutcome, makes: ReadonlyMap<string, unknown>, seats: Seats, anyone = false): Picks => {
		let options: readonly Pick[] = [{ values: EMPTY }]
		let complete = true
		/** 試的值用完了，型別還有別的（照數字處理的，和值太多的〔共識：D587 (5)〕）。 */
		const short: Reason[] = []
		for (const choice of outcome.choices ?? []) {
			const { noun, fresh } = choice
			const found = wantedAt(state, choice, makes, seats)
			const wanted = anyone ? undefined : found
			options = options.flatMap((option) => {
				const taken = new Map([...params, ...option.values])
				const add = (value: unknown, doubts: readonly Reason[] = []): Pick => ({ values: new Map([...option.values, [noun, value]]), ...doubts.length + (option.doubts?.length ?? 0) > 0 ? { doubts: [...option.doubts ?? [], ...doubts] } : {} })
				const unknownPick = (nouns: readonly string[]): readonly Reason[] => nouns.length === 0 ? [] : [{ code: 'value_unknown', operation, outcome: outcome.id, nouns }]
				const allowed = (value: unknown): boolean => (anyone && found !== undefined) || fits(state, noun, makes, seats.get(noun), value)
				if (wanted !== undefined) {
					const unsure = fresh ? freshAt(state, noun, taken)(wanted) : []
					return unsure === undefined ? [] : [add(wanted, unknownPick(unsure))]
				}
				if (fresh) {
					const offered = freshPicks(state, noun, taken)
					const own = offered.values.filter(item => allowed(item.value))
					complete &&= offered.complete
					if (!offered.complete && !offered.values.some(item => item.unsure.length === 0)) short.push({ code: 'fresh_not_exhausted', operation, outcome: outcome.id, noun })
					return own.map(({ value, unsure }) => add(value, unknownPick(unsure)))
				}
				const offered = (seats.has(noun) ? undefined : replaced?.(operation, noun)) ?? optionsFor(state, noun, taken.values())
				complete &&= offered.complete
				return offered.values.filter(allowed).map(value => add(value))
			})
		}
		// `fresh` 和同一個結果挑的其他值都不同，不看先後（17 §1.1）；值用得完的只看同一組的。
		const alone = (outcome.choices ?? []).filter(choice => choice.fresh).map(choice => choice.noun)
		const differs = (noun: string, other: string, own: ReadonlyMap<string, unknown>): boolean => {
			const pool = values.pool(noun)
			if (!pool) return wordOf(other, own.get(other)) !== wordOf(noun, own.get(noun))
			return !pool.has(other) || values.spentKey(world.noun(other)?.type, own.get(other)) !== values.spentKey(world.noun(noun)?.type, own.get(noun))
		}
		return { options: options.filter(({ values: own }) => alone.every(noun => [...own.keys()].every(other => other === noun || differs(noun, other, own)))), complete, ...short.length > 0 ? { short: distinctReasons(short) } : {} }
	}

	// ---- 環境事件、外面改的、沒有人做事 ----
	type Moved = Readonly<{ move: TransitionStep<State, Label>; names: Renaming; doubts: readonly Reason[]; beyond: Made['beyond'] }>
	const event = function* (state: State, item: EnvironmentEvent, only: ReadonlyMap<string, unknown> = EMPTY): Generator<Moved> {
		const touches = environmentTouches(world, item)
		const reach = reachOf(world, item.lifecycle)
		const at = { lifecycle: item.lifecycle, event: item.event }
		const own = lifecycleSubject(world, item.lifecycle)
		for (const seats of pairs(state, touches.subjects, EMPTY, only)) {
			const seat = own === undefined ? HERE : seats.get(own)!
			// 沒有放進來的主體自己走，誰都看不到。
			if (seat.at === 'unseen') continue
			const seen = momentAt(state, seats)
			const row = seen.lifecycles.get(item.lifecycle)
			const who = whoOf(state, seats, EMPTY, EMPTY)
			const label: Label = { kind: 'event', ...at, ...who ? { who } : {} }
			const lost = (): Moved => ({ move: { label, lost: true, doubts: reasonsOf([{ code: 'spec_invalid', ...at }]) }, names: EMPTY, doubts: [], beyond: NOTHING_BEYOND })
			if (!reach || typeof row !== 'number') {
				yield lost()
				continue
			}
			if (firstUnavailable(reach, row, [item.event]) === 0) continue
			const view = { moment: seen, given: EMPTY }
			const doubts: Reason[] = [...doubtsOf(seats), ...item.text.map(rule => ({ code: 'outcome_undecided' as const, ...at, rule }))]
			if (touches.unclear.length > 0) doubts.push({ code: 'subject_unclear', ...at })
			let stopped = false
			for (const { table, guard } of guardsOfLifecycle(item.lifecycle, world).filter(found => found.event === item.event)) {
				const answer = evaluator.table(table, view)
				if (answer.status === 'decided') {
					const value = answer.then[guard.output]
					stopped ||= value === undefined || !guard.values.includes(value)
				}
				else doubts.push(...answer.status === 'unknown' ? unknownReads(world, view, item.reads, { ...at, table: table.id }) : [{ code: 'outcome_undecided' as const, ...at, table: table.id }])
			}
			if (stopped) continue
			const [end] = fireEvents(reach, [row], [item.event])
			if (end === undefined) {
				yield lost()
				continue
			}
			const { state: done } = write(state, seats, { nouns: EMPTY, lifecycles: new Map([[item.lifecycle, end]]) }, EMPTY)
			const { state: to, names } = settle(done)
			const unsure = distinctReasons(doubts)
			yield { move: unsure.length > 0 ? { label, to, doubts: reasonsOf(unsure) } : { label, to }, names, doubts: unsure, beyond: beyond(state, done, []) }
		}
	}
	const free = changing.filter(noun => outside(noun) === 'free')
	/** `free` 的名詞從外面改成 `value`；屬於主體的，放進來的每一個各自改。 */
	const freed = (state: State, noun: string, value: unknown): readonly Readonly<{ to: State; names: Renaming }>[] => {
		const subject = subjectOf(noun)
		const found: State[] = []
		if (single(subject) && !(subject !== undefined && state.exists.get(subject) === false) && value !== state.nouns.get(noun)) found.push({ ...state, nouns: new Map([...state.nouns, [noun, value]]) })
		for (const [index, one] of (state.others.get(subject ?? '') ?? []).entries()) if (value !== one.nouns.get(noun)) found.push({ ...state, others: new Map([...state.others, [subject!, state.others.get(subject!)!.map((old, at) => at === index ? { ...one, nouns: new Map([...one.nouns, [noun, value]]) } : old)]]) })
		return found.map((item) => {
			const { state: to, names } = settle({ ...item, happened: undefined })
			return { to, names }
		})
	}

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
		/** 超出範圍的一步不走，只記下來。 */
		const stops = (what: What, over: Made['beyond'], after: State, doubts: readonly Reason[]): boolean => {
			if (over.size === 0) return false
			const by = [...over.keys()]
			omitted.add(reasonText({ code: 'not_found_in_range', ...what, nouns: [...by].sort() }))
			blocked.push({ what, by, reached: over, after, doubts })
			return true
		}
		for (const parts of operations) for (const { step, to, label, beyond: over } of call(state, parts)) {
			if (step.kind === 'lost') {
				if (first && step.outcome !== undefined) observer?.happened?.({ operation: parts.operation.id, outcome: step.outcome }, label)
				steps.push({ label, lost: true, doubts: reasonsOf(distinctReasons([...step.doubts, ...step.reasons])) })
				continue
			}
			if (first) observer?.happened?.({ operation: parts.operation.id, outcome: step.outcome }, label)
			if (stops({ operation: parts.operation.id, outcome: step.outcome }, over, to, step.doubts)) continue
			if (first) done.push({ operation: parts.operation.id, outcome: step.outcome, key: keyOf(to), sure: step.doubts.length === 0 })
			steps.push(step.doubts.length > 0 ? { label, to, doubts: reasonsOf(step.doubts) } : { label, to })
		}
		for (const item of relevant.environment) for (const { move, doubts, beyond: over } of event(state, item)) {
			const what = { lifecycle: item.lifecycle, event: item.event }
			if (first) observer?.happened?.(what)
			if (move.lost || !stops(what, over, move.to, doubts)) steps.push(move)
		}
		for (const noun of free) for (const value of optionsFor(state, noun, []).values) for (const { to } of freed(state, noun, value)) steps.push({ label: { kind: 'free', noun, value }, to })
		if (state.happened) steps.push({ label: { kind: 'idle' }, to: { ...state, happened: undefined } })
		if (first && observer?.expanded) {
			const to = steps.flatMap(step => step.lost ? [] : [{ key: keyOf(step.to), sure: step.doubts === undefined }])
			observer.expanded(state, key, { to: to.map(item => item.key), sure: to.filter(item => item.sure).map(item => item.key), made: done, blocked })
		}
		const [head, ...rest] = [...omitted].sort()
		return head === undefined ? { steps } : { steps, omitted: [head, ...rest] }
	}
	begin()

	/** 照走法裡的那一次再呼叫一次，結果和挑的值都一樣的。 */
	const again = (state: State, label: Extract<Label, { kind: 'call' }>) => [...made(state, operationParts(world, label.operation)!, label.params, { picked: label.picked.size > 0 ? label.picked : undefined, who: label.who ?? EMPTY })].filter(({ label: own }) => own.kind === 'call' && own.outcome === label.outcome && textOf([...own.picked]) === textOf([...label.picked]))
	const isOutside: System['outside'] = (state, label) => label.kind === 'call' && again(state, label).some(({ step }) => step.kind === 'lost' && step.doubts.length === 0 && step.reasons.every(reason => reason.code === 'value_out_of_type'))
	const apply: System['apply'] = (state, label) => {
		switch (label.kind) {
			case 'call': {
				return again(state, label).filter(({ step }) => step.kind === 'done').map(({ step, to, names }) => ({ step, to, names }))
			}
			case 'event': {
				const item = relevant.environment.find(own => own.lifecycle === label.lifecycle && own.event === label.event)!
				return [...event(state, item, label.who)].flatMap(({ move, names }) => move.lost ? [] : [{ step: undefined, to: move.to, names }])
			}
			case 'free': return freed(state, label.noun, label.value).map(item => ({ step: undefined, ...item }))
			default: return [{ step: undefined, to: { ...state, happened: undefined }, names: EMPTY }]
		}
	}
	return { system: { starts, next, key: keyOf }, momentOf, moments, here, apply, outside: isOutside, exhausted, origins, starts: starts.length, overflow }
}

/** 照數字處理的 `fresh`，用過的值最多有幾種。 */
const MOST_SPENT = 100
/** 試 `size` 個值時最多挑幾次：從裡面挑這麼多個以內，不超過 {@link MOST_SPENT} 種。 */
function mostPicks(size: number): number {
	let [most, ways, total] = [0, 1, 1]
	for (; most < size; most++) {
		ways = ways * (size - most) / (most + 1)
		total += ways
		if (total > MOST_SPENT) break
	}
	return most
}

/** 值用得完的一組裡挑過的一個值，和 {@link nameKey} 分得開。 */
const poolKey = ({ index }: Pool, key: string): string => `pool${index} ${key}`
/**
 * 值有限、不在哪一組裡的文字。只在先只放主張說的那一個時才會記到：名字是沒有放進來的主體用掉的，碰到它的那一步本來就不確定，不會單靠這一筆說出確定的答案；
 * 真的放進來之後，名字在 `others` 裡看得到。仍然照字面記對，不靠別的地方擋住。
 */
const LOOSE = 'pool- '
/** {@link poolKey} 裡的值；不是的是 undefined。 */
const wordInPool = (key: string): string | undefined => key.startsWith('pool') ? key.slice(key.indexOf(' ') + 1) : undefined

export function reasonsOf(reasons: readonly Reason[]): TransitionReasons {
	const [first, ...rest] = [...new Set(reasons.map(reasonText))].sort()
	if (first === undefined) throw new Error('A doubtful step must say why (17 §5.6)')
	return [first, ...rest]
}

