import { isRecord } from '../../../domain/validation'
import type { ClaimCondition } from '../claim-format'
import type { ExpressionWorld } from '../expression-world'
import { OUTSIDE_FIELD } from '../noun-state'
import { readsList } from '../noun-type'
import type { Evaluator } from './evaluate'
import { partParents, readPlaces, storedPart, visitThrough, type Comparison, type Depth, type Facts } from './facts'
import type { View } from './moment'
import { FIXED_FROM, mapNames, textOf } from './names'
import { numberOf, order, plus, type Rational } from './numbers'
import { compilePatched, truthOf, type Patched } from './patched'
import { mergeReads, type Reads } from './reads'
import { distinctReasons, type Reason } from './reasons'
import type { Relevant } from './relevant'
import type { Blocked, Crowd, State, Taken, What } from './system'
import { creatorsOf, lifecycleSubject, operationTouches, ownerOf } from './subjects'
import { placeKey } from './terms'
import { valuesAt, type Bounds, type Values } from './values'

/**
 * 碰得到門檻才算數（17 §5.1〔共識：D555 (10)、D564 (1)、D570 (7)、D571〕）：主張拿清單的筆數、加總或會變的整數去比，而檢查的範圍擋下過會改到它的操作時，要看過兩邊剛好相等、而且還放得下，才能說成立。
 *
 * 每一個狀態記下每個比較的樣子，走完再照每一組值看。`recoverability` 的 `when`、`absence` 的 `after` 也看，`until` 在範圍裡可能成立過才看（D586 (2)）。
 * 比規則寫的多看一件事，只會多說沒有查完：逐筆的比較拿存下來的欄位分組時，分不出是哪一筆碰到的，當成沒有碰到。
 */
export type Thresholds = Readonly<{
	watch: (state: State, key: string, moves: Readonly<{ to: readonly string[]; sure: readonly string[]; made: readonly Taken[]; blocked: readonly Blocked[] }>, view: (state: State) => View) => void
	/** 從每一組起點各自看：沒有碰到門檻的比較。`stops` 是 `until` 在範圍裡可能成立過，或被擋的一步做完就可能成立；不可能的不用看它的比較，範圍外面才成立只會讓要看的時間更短（D586 (2)）。 */
	missed: (starts: Starts, stops: boolean) => readonly Missed[]
	/** 放大重走之後（D584 (1)）：這幾個比較，有哪個操作的結果會讓它翻面，卻只在被放大過的限定擋住的一步看得到。 */
	stuck: (starts: Starts, again: readonly Missed[], larger: ReadonlySet<string>) => readonly Missed[]
	/** 起點是哪一組：`fixed` 和沒寫的起始值。 */
	groupOf: (state: State) => string
	/** 一個狀態裡這幾個值各是什麼；還沒有的是 undefined。 */
	fixedIn: (state: State) => readonly (string | undefined)[]
}>

type Starts = readonly Readonly<{ key: string; group: string }>[]
/** 被擋的一步：擋住它的限定，和做完之後各會是多少（清單是筆數，數字是那幾個數）。 */
export type Stopped = ReadonlyMap<string, readonly Rational[]>

/**
 * `by` 是擋下來的限定。`again` 是同一個方向的翻面在沒被擋的一步看過：放大一次重走，沒有反例就算數（D584 (1)）。
 * `steps` 是每一步各被哪幾個限定擋住：同一步的要一起放大，而且要放得下做完的樣子，不然還是走不過去。
 * `doubts` 是那幾步本來就只是可能做得到的原因。`wrong` 是那一步做完主張就不成立（`beyond.ts`）：重走不管看到什麼，都不說成立。
 */
export type Missed = Readonly<{ reason: Reason; by: readonly string[]; again: boolean; steps: readonly Stopped[]; index?: number; wrong?: true; doubts?: readonly Reason[] }>

type Probe = Readonly<{
	comparison: Comparison
	index: number
	compiled: Patched | undefined
	/** 拿來比的清單，和自己加減的數。 */
	lists: readonly string[]
	numbers: readonly string[]
	/** 每一組各自要碰到的：比較讀到的、直接存進去的值。`perRow` 是有清單的欄位。 */
	direct: readonly string[]
	perRow: boolean
	/** 會改到它的操作（一路往上算），和它們碰到的主體裡，真的放了好幾個的那幾種。 */
	operations: ReadonlySet<string>
	kinds: readonly string[]
}>
/**
 * 一個狀態裡一個比較的樣子：`hit` 是剛好相等又放得下，`yes`、`no` 是看到成立、不成立，`sure` 是兩個都知道。
 * `flips` 是被擋的一步做完會怎麼翻面（{@link turn}，看不出來的是 undefined），和擋住它的限定。`what` 是哪個操作的哪個結果。
 */
type Mark = Readonly<{ group: string; hit: boolean; yes: boolean; no: boolean; sure: boolean; blocked: readonly string[]; flips: readonly Readonly<{ turn: string | undefined; what: string; step: Stopped; doubts: readonly Reason[] }>[]; set: boolean }>

type Side = Readonly<{ yes: unknown; no: unknown }>
const whatOf = (what: What): string => 'operation' in what ? `${what.operation}/${what.outcome}` : `${what.lifecycle}/${what.event}`
/** 環境事件不分會不會改到，都算。 */
const isBy = (what: What, operations: ReadonlySet<string>): boolean => !('operation' in what) || operations.has(what.operation)
/** 翻面的方向：做之前和做之後各是成立還是不成立。沒有翻面時是空的。 */
const turn = (from: Side, to: Side): string => from.yes === to.yes && from.no === to.no ? '' : `${String(from.yes)}/${String(from.no)} ${String(to.yes)}/${String(to.no)}`

export function thresholdsOf(world: ExpressionWorld, facts: Facts, relevant: Relevant, values: Values, evaluator: Evaluator, rows: ReadonlyMap<string, number>, bounds: Bounds, additions: ReadonlyMap<string, number>, crowd: Crowd): Thresholds {
	const probes = facts.comparisons.flatMap((comparison, index): readonly Probe[] => {
		if (comparison.claim === undefined || comparison.claim === 'assume') return []
		const lists = new Set<string>()
		let counts = false
		const args = comparison.args
		visitThrough(world, args, comparison.items, comparison.context.given, 'value', (node) => {
			if (!readsList(node) || (node.op !== 'count' && node.op !== 'sum')) return
			counts = true
			if (typeof node.list === 'string') lists.add(node.list)
			else for (const place of readPlaces(world, facts, node.list, comparison.items, comparison.context)) lists.add(place.noun)
		})
		const read = (depth: Depth) => readPlaces(world, facts, args, comparison.items, comparison.context, depth).filter(place => !comparison.context.given.has(place.noun))
		const places = read('value')
		const moving = places.filter(place => numberTyped(place.type) && !values.group(place) && facts.sources.has(placeKey(place)))
		if (!counts && moving.length === 0) return []
		const numbers = places.map(placeKey).filter(key => values.bounds.has(key))
		// 只有另外有加減出來的整數時，直接存進去的才各自算一組。
		const direct = numbers.length === 0 ? [] : places.filter(place => !values.bounds.has(placeKey(place)) && !values.group(place) && facts.sources.has(placeKey(place)))
		const operations = affecting(world, facts, relevant, new Set([...read('all').map(place => place.noun), ...lists]))
		const kinds = crowd.placed ? [...crowd.kinds].filter(kind => [...operations].some(id => operationTouches(world, id).subjects.has(kind))) : []
		return [{ comparison, index, compiled: compile(world, comparison), lists: [...lists], numbers, direct: direct.filter(place => place.fields.length === 0).map(placeKey), perRow: direct.some(place => place.fields.length > 0), operations, kinds }]
	})
	const free = [...relevant.nouns.keys()].filter(noun => world.noun(noun)?.data[OUTSIDE_FIELD] === 'free' && !values.group(noun)).sort()
	const still = [...relevant.nouns.keys()].filter((noun) => {
		const { kind } = ownerOf(world, noun)
		if (kind === 'none' || values.constant(noun) !== undefined) return false
		return world.noun(noun)?.data[OUTSIDE_FIELD] === 'fixed' || values.initial(noun) === undefined
	}).sort()
	const rigid = still.filter(noun => !values.group(noun))
	/** 可以互換的名字每一步都重新編號，只看這幾個之間一不一樣，照先後寫。寫出來的、`for` 的不換，照原樣。 */
	const stillIn = (state: State): readonly (string | undefined)[] => {
		const names = new Map<string, string>()
		return still.map(noun => state.nouns.has(noun)
			? textOf(mapNames(values, noun, state.nouns.get(noun), (key, { index }) => {
					if (index >= FIXED_FROM) return undefined
					if (!names.has(key)) names.set(key, `\u0000${names.size}`)
					return names.get(key)
				}))
			: undefined)
	}
	const marks = new Map<string, Readonly<{ to: readonly string[]; sure: readonly string[]; made: readonly Taken[]; marks: readonly Mark[] }>>()

	const look = (probe: Probe, view: View) => {
		const found = probe.compiled?.run(evaluator.inputs(probe.compiled.closure, view))
		return found && { equal: found('equal') === true, yes: truthOf(found('yes')), no: truthOf(found('no')) }
	}
	/** 別的主體自己的，外面決定的和沒寫的起始值：和主張說的那一個一樣，分開看。 */
	const ownOf = ({ others }: State): readonly string[] => [...others.values()].flat().flatMap(({ nouns }) => {
		const own = [...free, ...rigid].filter(noun => nouns.has(noun)).map(noun => [noun, nouns.get(noun)])
		return own.length > 0 ? [textOf(own)] : []
	}).sort()
	/** 再加一次、再減一次都還在範圍裡，也還放得下一個主體（少放一個時就剛好相等）。 */
	const fits = ({ lists, numbers, kinds }: Probe, { moment }: View, { others }: State): boolean => kinds.every(kind => (others.get(kind)?.length ?? 0) + (relevant.claim.subjects.has(kind) ? 1 : 0) < (rows.get(kind) ?? Number.POSITIVE_INFINITY)) && lists.every((list) => {
		const most = rows.get(list)
		const value = moment.nouns.get(list)
		return most === undefined || (Array.isArray(value) && value.length + (additions.get(list) ?? Number.POSITIVE_INFINITY) <= most)
	}) && numbers.every((key) => {
		const { min, max, up, down, place } = bounds.get(key)!
		return valuesAt(moment.nouns.get(place.noun), place.fields).every((item) => {
			const number = numberOf(item)
			return number !== undefined && up !== undefined && down !== undefined && order(plus(number, up), max) <= 0 && order(number, plus(min, down)) >= 0
		})
	})
	const walkFrom = (keys: readonly string[], next: 'to' | 'sure'): ReadonlySet<string> => {
		const reached = new Set(keys)
		for (const key of reached) for (const item of marks.get(key)?.[next] ?? []) reached.add(item)
		return reached
	}
	/** 每一組起點走得到的狀態，和每一步都確定做得到就走得到的（起點是猜的另外列成限定，這裡不看）。 */
	const reachable = (starts: Starts): readonly Readonly<{ reached: ReadonlySet<string>; certain: ReadonlySet<string> }>[] => {
		const groups = new Map<string, string[]>()
		for (const { key, group } of starts) groups.set(group, [...groups.get(group) ?? [], key])
		return [...groups.values()].map(keys => ({ reached: walkFrom(keys, 'to'), certain: walkFrom(keys, 'sure') }))
	}
	const reasonAt = (index: number, by: Iterable<string>): Reason => ({ code: 'threshold_not_reached', comparison: placeOf(facts, index), nouns: [...by].sort() })
	return {
		groupOf: state => textOf(rigid.map(noun => state.nouns.get(noun))),
		fixedIn: stillIn,
		watch: (state, key, { to, sure: certain, made, blocked }, view) => {
			if (probes.length === 0) return
			const now = view(state)
			marks.set(key, { to, sure: certain, made, marks: probes.map((probe): Mark => {
				const own = blocked.filter(item => isBy(item.what, probe.operations))
				const seen = look(probe, now)
				const sure = (side: typeof seen): side is NonNullable<typeof seen> => side !== undefined && side.yes !== 'unknown' && side.no !== 'unknown'
				const flips = own.flatMap((item) => {
					const after = look(probe, view(item.after))
					const found = sure(seen) && sure(after) ? turn(seen, after) : undefined
					return found === '' ? [] : [{ turn: found, what: whatOf(item.what), step: item.reached, doubts: item.doubts }]
				})
				// 直接設成的數超出上限被擋掉：當成放不下。
				const set = own.some(({ what, by: stops }) => 'operation' in what && stops.some(by => probe.numbers.includes(by) && facts.sources.get(by)!.some(source => source.context.operation === what.operation && source.context.outcome === what.outcome && !partParents(facts, storedPart(world, source), source.context).some(from => placeKey(from.place) === by && !source.context.given.has(from.place.noun)))))
				return {
					group: textOf([[...free, ...probe.direct].map(noun => now.moment.nouns.get(noun)), ownOf(state)]),
					hit: seen?.equal === true && own.length === 0 && fits(probe, now, state),
					yes: seen?.yes === true,
					no: seen?.no === true,
					sure: sure(seen),
					blocked: [...new Set(own.flatMap(item => item.by))],
					flips,
					set,
				}
			}) })
		},
		missed: (starts, stops) => {
			const found = new Map<number, Readonly<{ by: Set<string>; again: boolean; steps: readonly Stopped[]; doubts: readonly Reason[] }>>()
			for (const { reached, certain } of reachable(starts)) {
				for (const [at, probe] of probes.entries()) {
					if (probe.comparison.claim === 'until' && !stops) continue
					const seen = new Map<string, { hit: boolean; yes: boolean; no: boolean }>()
					const blocked = new Set<string>()
					/** 沒被擋、確定做得到的步看過的翻面（D587 (3)）。 */
					const turned = new Set<string>()
					const flips: Mark['flips'][number][] = []
					let set = false
					for (const key of reached) {
						const mark = marks.get(key)?.marks[at]
						if (!mark) continue
						const known = seen.get(mark.group) ?? { hit: false, yes: false, no: false }
						seen.set(mark.group, { hit: known.hit || mark.hit, yes: known.yes || mark.yes, no: known.no || mark.no })
						for (const by of mark.blocked) blocked.add(by)
						flips.push(...mark.flips)
						if (certain.has(key)) for (const next of marks.get(key)!.sure) {
							const after = marks.get(next)?.marks[at]
							if (mark.sure && after?.sure) turned.add(turn(mark, after))
						}
						set ||= mark.set
					}
					if (blocked.size === 0) continue
					const met = [...seen.values()].every(({ hit, yes, no }) => (hit && !set) || (probe.lists.length === 0 && yes && no))
					const known = found.get(probe.index)
					const again = !probe.perRow && probe.compiled !== undefined && met && flips.every(item => item.turn !== undefined && turned.has(item.turn))
					if (again && flips.length === 0) continue
					found.set(probe.index, { by: new Set([...known?.by ?? [], ...again ? flips.flatMap(item => [...item.step.keys()]) : blocked]), again: again && known?.again !== false, steps: [...known?.steps ?? [], ...flips.map(item => item.step)], doubts: distinctReasons([...known?.doubts ?? [], ...flips.flatMap(item => item.doubts)]) })
				}
			}
			return [...found].map(([index, { by, again, steps, doubts }]): Missed => ({ reason: reasonAt(index, by), by: [...by].sort(), again, steps, index, doubts }))
		},
		stuck: (starts, again, larger) => {
			const found = new Map<number, Set<string>>()
			for (const { reached, certain } of reachable(starts)) for (const [at, { index }] of probes.entries()) {
				if (!again.some(item => item.index === index)) continue
				/** 確定做得成的翻面，和被擋下來的翻面各被哪幾個限定擋住。 */
				const turned = new Set<string>()
				const blocked = new Map<string, Set<string>>()
				for (const key of reached) {
					const state = marks.get(key)
					const mark = state?.marks[at]
					if (!mark) continue
					if (certain.has(key)) for (const step of state.made) {
						if (!step.sure) continue
						const after = marks.get(step.key)?.marks[at]
						if (mark.sure && after?.sure) turned.add(textOf([whatOf(step), turn(mark, after)]))
					}
					for (const flip of mark.flips) {
						const by = [...flip.step.keys()].filter(item => larger.has(item))
						const own = textOf([flip.what, flip.turn ?? null])
						if (by.length > 0) blocked.set(own, new Set([...blocked.get(own) ?? [], ...by]))
					}
				}
				for (const [own, by] of blocked) if (!turned.has(own)) found.set(index, new Set([...found.get(index) ?? [], ...by]))
			}
			return [...found].map(([index, by]): Missed => ({ reason: reasonAt(index, by), by: [...by].sort(), again: false, steps: [], index }))
		},
	}
}

/** 主張的一個比較寫成位置：條件的欄位和它是那個欄位裡的第幾個。 */
export function placeOf(facts: Facts, index: number): string {
	const { claim } = facts.comparisons[index]!
	return `${claim}#${facts.comparisons.slice(0, index).filter(item => item.claim === claim).length}`
}

const numberTyped = (type: unknown): boolean => isRecord(type) && ['integer', 'decimal', 'money', 'duration', 'instant'].includes(String(type.type))

/** 主張的一個條件求不出來、又不是讀到不知道的值時，是哪幾個比較求不出（17 §5.6「求不出的是那個運算」）：沒給的值拿去比、除以零。 */
export function unsolved(world: ExpressionWorld, facts: Facts, evaluator: Evaluator): (field: ClaimCondition, view: View) => readonly string[] {
	const compiled = new Map<number, Patched | undefined>()
	return (field, view) => facts.comparisons.flatMap((comparison, index) => {
		if (comparison.claim !== field) return []
		if (!compiled.has(index)) compiled.set(index, compile(world, comparison))
		const own = compiled.get(index)
		return own && truthOf(own.run(evaluator.inputs(own.closure, view))('yes')) === 'unknown' ? [placeOf(facts, index)] : []
	})
}

/** 逐筆運算裡的比較，外面包成「有一筆」：`equal` 剛好相等，`yes` 成立，`no` 不成立。 */
function compile(world: ExpressionWorld, { op, args, scopes }: Comparison): Patched | undefined {
	if (args.some(arg => isRecord(arg) && arg.with !== undefined)) return undefined
	const own = { op, args: op === 'in' ? [args[0], args.slice(1)] : args }
	const within = (predicate: unknown): unknown => scopes.reduceRight<unknown>((holds, scope) => ({ op: 'exists', list: scope.list, ...(scope.as === undefined ? {} : { as: scope.as }), holds: scope.where === undefined || scope.where === null ? holds : { op: 'all', args: [scope.where, holds] } }), predicate)
	const equal = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'].includes(op) ? { op: 'eq', args } : { op: 'not', args: [{ op: 'any', args: [own, { op: 'not', args: [own] }] }] }
	return compilePatched(world, { predicates: { equal: within(equal), yes: within(own), no: within({ op: 'not', args: [own] }) } })
}

/** 會改到這些名詞的操作，一路往上算（D571 (2)）：存進它的式子和條件讀到的、狀態由誰觸發、碰到的主體由誰建立。 */
export function affecting(world: ExpressionWorld, facts: Facts, relevant: Relevant, start: ReadonlySet<string>, from: ReadonlySet<string> = new Set()): ReadonlySet<string> {
	const nouns = new Set(start)
	const lifecycles = new Set<string>()
	const operations = new Set(from)
	const take = (reads: Pick<Reads, 'nouns' | 'lifecycles'>) => {
		for (const noun of reads.nouns) nouns.add(noun)
		for (const lifecycle of reads.lifecycles) lifecycles.add(lifecycle)
	}
	const size = () => nouns.size + lifecycles.size + operations.size
	for (let before = -1; before !== size();) {
		before = size()
		const subjects = new Set([...[...nouns].flatMap((noun) => {
			const owner = ownerOf(world, noun)
			return owner.kind === 'subject' ? [owner.subject] : []
		}), ...[...lifecycles].flatMap(id => lifecycleSubject(world, id) ?? []), ...[...operations].flatMap(id => [...operationTouches(world, id).subjects])])
		for (const subject of subjects) for (const id of creatorsOf(world, subject)) operations.add(id)
		for (const { operation, conditions, outcomes, lists } of facts.parts) {
			const changing = outcomes.some(({ outcome, changes }) => [...changes.keys()].some(noun => nouns.has(noun)) || (outcome.events ?? []).some(event => lifecycles.has(event.lifecycleId)))
			if (changing) operations.add(operation.id)
			if (!operations.has(operation.id)) continue
			for (const list of lists) nouns.add(list)
			take(mergeReads([...conditions.map(part => part.reads), ...outcomes.flatMap(part => [...part.limits.map(limit => limit.reads), ...[...part.changes].flatMap(([noun, effects]) => nouns.has(noun) ? effects.map(effect => effect.reads) : [])])]))
			for (const { outcome } of outcomes) for (const event of outcome.events ?? []) lifecycles.add(event.lifecycleId)
		}
		for (const event of relevant.environment) if (lifecycles.has(event.lifecycle)) take(event.reads)
	}
	return operations
}
