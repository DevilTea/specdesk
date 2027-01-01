import { UNKNOWN_VALUE, type ExpressionUncertainInputs } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import { compiledName } from '../decision-table-compile'
import type { StoredValue } from '../decision-table'
import { worldOutputs, type ExpressionWorld } from '../expression-world'
import { fieldValueType, readsList, toBedrockType, type StoredFieldType, type StoredNounType } from '../noun-type'
import { createEvaluator, inputOf, type Evaluator } from './evaluate'
import { entangledValues, isStored } from './entangled'
import { COMPARISON_OPS, exactPlace, referenceOf, type Comparison, type Context, type Facts, type Source } from './facts'
import type { View } from './moment'
import { textOf } from './names'
import { isNumeric, numberOf, order } from './numbers'
import { compilePatched, hole, truthHole, truthOf, BOOLEAN_HOLE, type HoleType, type Patched } from './patched'
import type { Reason } from './reasons'
import { bodyOf } from './subjects'
import type { PartialValues } from './taint'
import { placeOf } from './thresholds'
import { enter, placeKey, type Item, type Place } from './terms'
import { valuesAt, type Values } from './values'

/**
 * 只試了幾個值的，比較的兩邊都要看過（17 §5.1〔共識：D566〕）：讀到它們的每一個比較，把試過的值自由搭配，要成立和不成立都有，才能說成立。
 *
 * 搭配用同一套求值，值換成 {@link hole}。看不懂的寫法、搭配太多看不完的，都當成沒有看過。
 */
export type Coverage = Readonly<{
	/** 走過的時刻的值。 */
	watch: (view: View) => void
	/** 這個操作做了一次，給和挑的是這些。 */
	called: (operation: string, outcome: string, values: ReadonlyMap<string, unknown>) => void
	/** `possible`：這幾個值固定、別的只試了幾個值的都不知道時，選不選得到這個結果。 */
	missed: (stop: () => boolean, possible: Possible) => readonly Reason[]
	/** 把讀到「只試了幾個值」的比較都當成不知道；型別已經決定的除外。`known` 是這個操作固定成某個值的參數，只讀到它們的比較照算。 */
	masked: (known?: Readonly<{ operation: string; nouns: ReadonlySet<string> }>) => Evaluator
}>

export type Possible = (operation: string, outcome: string, given: ReadonlyMap<string, unknown>) => boolean

/** 一個比較最多搭配幾次。 */
const MOST = 40_000
/** 存進去之前試過的一個值，最多記幾種給法。 */
const MOST_WAYS = 50
/** 一個式子把讀到的定義都展開，最多幾個節點。一串公式各讀前一個兩次時，展開後每一層多一倍；超過的當成看不懂，只會多說沒有查完。 */
const MOST_NODES = 20_000

type Slot = Readonly<{ name: string; place: Place | undefined; given: boolean; from?: Readonly<{ noun: string; operation: string | undefined; outcome?: string | undefined }>; counted?: string; written?: readonly unknown[] }>

export function coverageOf(world: ExpressionWorld, facts: Facts, values: Values, partial: PartialValues, evaluator: Evaluator): Coverage {
	const checks = facts.comparisons.flatMap((comparison, index) => partial.reads(comparison).length > 0 && partial.decided(comparison) === undefined ? [{ comparison, index }] : [])
	/** 要記下走過的值的地方。 */
	const walked = new Map<string, Readonly<{ place: Place; seen: Set<unknown> }>>()
	const keep = (place: Place) => {
		if (!walked.has(placeKey(place))) walked.set(placeKey(place), { place, seen: new Set() })
	}
	/** 不讀到「只試了幾個值」的 `count`、`sum`：代走過的時刻算出來的值。 */
	const counts = new Map<string, Readonly<{ compiled: Patched; seen: Set<unknown> }>>()

	/** 把比較裡讀值的地方換成洞；換不了的是 undefined。 */
	const open = (args: readonly unknown[], context: Context, items: Item | undefined) => {
		const slots = new Map<string, Slot>()
		const holes: Record<string, HoleType> = {}
		let failed = false
		let nodes = 0
		const slot = (key: string, type: unknown, rest: Omit<Slot, 'name'>): unknown => {
			let known = slots.get(key)
			if (!known) {
				slots.set(key, known = { name: `v${slots.size}`, ...rest })
				holes[known.name] = type as HoleType
			}
			return hole(known.name)
		}
		const typeOf = (type: Place['type']): unknown => {
			const own = fieldValueType(type as StoredFieldType | undefined, world.lists)
			return own && toBedrockType(own as StoredNounType, 'id', world.universe, { names: compiledName })
		}
		const change = (node: unknown, own: Item | undefined, seen: readonly string[]): unknown => {
			if (Array.isArray(node)) return node.map(item => change(item, own, seen))
			if (!isRecord(node) || isRecord(node.literal) || Object.hasOwn(node, 'absent')) return node
			if (++nodes > MOST_NODES) failed = true
			if (failed) return node
			if (typeof node.with === 'string') {
				const place: Place = { noun: node.with, fields: [], type: world.noun(node.with)?.type }
				return slot(`with/${node.with}/${String(node.operation)}`, typeOf(place.type), { place, given: true, from: { noun: node.with, operation: node.operation as string | undefined } })
			}
			if (readsList(node)) {
				const key = JSON.stringify(node)
				const type = node.op === 'count' ? { type: 'integer' } : summed(node, own)
				if (own !== undefined || !type || partial.reads({ op: 'eq', args: [node], items: own, scopes: [], context }).length > 0 || mentions(node, context.given)) {
					failed = true
					return node
				}
				if (!counts.has(key)) {
					const compiled = compilePatched(world, { formulas: { total: { type, expression: node } } })
					if (compiled) counts.set(key, { compiled, seen: new Set() })
				}
				if (!counts.has(key)) failed = true
				return slot(`count/${key}`, type, { place: undefined, given: false, counted: key })
			}
			const to = node.follow === undefined ? referenceOf(world, node, context.given) : undefined
			if (to?.kind === 'output') {
				const { type, table } = worldOutputs(world).get(to.target) ?? {}
				const rows = Array.isArray(table?.table.rules) ? table.table.rules as readonly { then?: Readonly<Record<string, StoredValue>> }[] : []
				return slot(`output/${to.target}`, type && toBedrockType(type, 'id', world.universe, { names: compiledName }), { place: undefined, given: false, written: [...new Set(rows.flatMap(row => row.then?.[to.target] ?? []))].map(inputOf) })
			}
			if (to && !seen.includes(to.target)) {
				const body = change(bodyOf(world, to.target), undefined, [...seen, to.target])
				return to.kind === 'predicate' && typeof node.noun === 'string' ? asValue(body) : body
			}
			if (typeof node.noun === 'string' || typeof node.field === 'string') {
				const place = exactPlace(world, node, own, context)
				if (!place || typeOf(place.type) === undefined || place.type?.type === 'list' || place.type?.type === 'record') {
					failed = true
					return node
				}
				const given = typeof node.noun === 'string' && context.given.has(node.noun)
				if (!given) keep(place)
				return slot(`${typeof node.field === 'string' ? `row/${String(node.of)}/` : ''}${placeKey(place)}`, typeOf(place.type), { place, given, ...(given ? { from: { noun: place.noun, operation: context.operation, outcome: context.outcome } } : {}) })
			}
			if (typeof node.op !== 'string') {
				failed = true
				return node
			}
			return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, key === 'args' || key === 'arg' || key === 'condition' || key === 'then' || key === 'else' ? change(item, own, seen) : item]))
		}
		const changed = args.map(arg => change(arg, items, []))
		return failed ? undefined : { args: changed, slots: [...slots.values()], holes }
	}
	const summed = (node: Readonly<Record<string, unknown>>, items: Item | undefined): HoleType | undefined => {
		if (node.op !== 'sum') return undefined
		const [first] = facts.parents(node.of, enter(world, node, items), { given: new Set(), at: {} })
		const type = first && fieldValueType(first.place.type as StoredFieldType, world.lists)
		if (!isNumeric(type)) return undefined
		const rest = unbounded(toBedrockType(type as StoredNounType, 'id', world.universe, { names: compiledName }) as unknown as Record<string, unknown>)
		return rest
	}

	const prepared = checks.map(({ comparison, index }) => {
		const { op, args, items, context } = comparison
		const found = open(args, context, items)
		const compiled = found && compilePatched(world, { predicates: { holds: { op, args: op === 'in' ? [found.args[0], found.args.slice(1)] : found.args } }, holes: found.holes })
		// 存進來的式子也要代一次：先準備好要記的地方。
		return { comparison, index, found, compiled }
	})
	const stores = new Map<string, readonly Readonly<{ slots: readonly Slot[]; compiled: Patched | undefined; source: Source }>[]>()
	const prepareStores = (key: string) => {
		if (stores.has(key)) return
		stores.set(key, [])
		const place = facts.places.get(key)
		const type = place && fieldValueType(place.type as StoredFieldType, world.lists)
		stores.set(key, (facts.sources.get(key) ?? []).map((source) => {
			if (source.by === 'places') {
				for (const from of source.places) keep(from)
				return { slots: source.places.map((from, at) => ({ name: `v${at}`, place: from, given: source.context.given.has(from.noun) && from.fields.length === 0, ...(source.context.given.has(from.noun) && from.fields.length === 0 ? { from: { noun: from.noun, operation: source.context.operation, outcome: source.context.outcome } } : {}) })), compiled: undefined, source }
			}
			const found = open([source.value], source.context, source.items)
			if (!found || !type) return { slots: [], compiled: undefined, source }
			// 存不進去的值也算試過：不看型別的上下限。
			const free = unbounded(toBedrockType(type as StoredNounType, 'id', world.universe, { names: compiledName }) as unknown as Record<string, unknown>)
			return { slots: found.slots, compiled: compilePatched(world, { formulas: { stored: { type: free, expression: found.args[0] } }, holes: found.holes }), source }
		}))
		for (const { slots } of stores.get(key)!) for (const slot of slots) if (slot.place && !slot.given) prepareStores(placeKey(slot.place))
	}
	for (const { found } of prepared) for (const slot of found?.slots ?? []) if (slot.place && !slot.given) prepareStores(placeKey(slot.place))

	const watch = (view: View) => {
		for (const { place, seen } of walked.values()) for (const value of valuesAt(view.moment.nouns.get(place.noun), place.fields)) if (value !== UNKNOWN_VALUE) seen.add(value)
		for (const { compiled, seen } of counts.values()) {
			const value = compiled.run(evaluator.inputs(compiled.closure, view))('total')
			if (value !== UNKNOWN_VALUE) seen.add(value)
		}
	}

	// ---- 和別的參數糾纏在一起的：要真的做過，或確定做不到 ----
	const entangled = entangledValues(world, facts, values, partial)
	/** 操作的哪個結果，和哪幾個一起給的值，要記下做過的。 */
	const asked = new Map<string, Readonly<{ nouns: readonly string[]; done: Set<string> }>[]>()
	const callOf = (operation: string | undefined, nouns: readonly string[]) => {
		const sorted = [...new Set(nouns)].sort()
		const known = asked.get(operation ?? '') ?? []
		asked.set(operation ?? '', known)
		let found = known.find(item => item.nouns.join() === sorted.join())
		if (!found) known.push(found = { nouns: sorted, done: new Set() })
		return found
	}
	const doneKey = (outcome: string, nouns: readonly string[], given: ReadonlyMap<string, unknown>): string => textOf([outcome, ...nouns.map(noun => given.get(noun))])
	const register = (slots: readonly Slot[]) => {
		for (const [operation, own] of Map.groupBy(slots.flatMap(slot => slot.from?.operation === undefined ? [] : [slot.from]), from => from.operation!)) if (entangled(operation, own.map(from => from.noun))) callOf(operation, own.map(from => from.noun))
	}
	for (const { comparison, found } of prepared) if (comparison.claim !== undefined || isStored(comparison)) register(found?.slots ?? [])
	for (const all of stores.values()) for (const { slots } of all) register(slots)
	const called: Coverage['called'] = (operation, outcome, given) => {
		for (const { nouns, done } of asked.get(operation) ?? []) done.add(doneKey(outcome, nouns, given))
	}

	const missed = (stop: () => boolean, possible: Possible): readonly Reason[] => {
		const tried = new Map<string, readonly unknown[]>()
		/** 存進去之前試過的值是哪幾次給的。 */
		const ways = new Map<string, Map<unknown, (readonly (readonly [Slot, unknown])[])[]>>()
		const way = (key: string, value: unknown, from: readonly (readonly [Slot, unknown])[]) => {
			const own = ways.get(key) ?? new Map<unknown, (readonly (readonly [Slot, unknown])[])[]>()
			ways.set(key, own)
			const known = own.get(value) ?? []
			own.set(value, known)
			if (known.length < MOST_WAYS) known.push(from)
		}
		const sure = new Map<string, boolean>()
		const judged = (key: string, answer: () => boolean): boolean => {
			const known = sure.get(key)
			if (known !== undefined) return known
			// 繞回自己的當成沒有試過。
			sure.set(key, false)
			const found = answer()
			sure.set(key, found)
			return found
		}
		/** 這幾個值真的算試過：糾纏在一起的（`entangled.ts`），要真的做過，或別的都不知道時也做不到。 */
		const triedFully = (from: readonly (readonly [Slot, unknown])[]): boolean => {
			const given = from.flatMap(([slot, value]) => slot.from?.operation === undefined ? [] : [{ ...slot.from, value }])
			for (const [operation, own] of Map.groupBy(given, item => item.operation!)) {
				const nouns = own.map(item => item.noun)
				if (!entangled(operation, nouns)) continue
				const together = new Map(own.map(item => [item.noun, item.value]))
				const outcomes = own[0]!.outcome === undefined ? facts.parts.find(item => item.operation.id === operation)!.outcomes.map(item => item.outcome.id) : [own[0]!.outcome]
				const call = callOf(operation, nouns)
				if (!outcomes.every(outcome => judged(`call ${operation} ${call.nouns.join()} ${doneKey(outcome, call.nouns, together)}`, () => call.done.has(doneKey(outcome, call.nouns, together)) || (!stop() && !possible(operation, outcome, together))))) return false
			}
			return from.every(([slot, value]) => slot.place === undefined || slot.from !== undefined || held(placeKey(slot.place), value))
		}
		const held = (key: string, value: unknown): boolean => walked.get(key)?.seen.has(value) === true || !ways.get(key)?.has(value) || judged(`place ${key} ${textOf([value])}`, () => ways.get(key)!.get(value)!.some(triedFully))
		const given = (noun: string): readonly unknown[] => {
			const group = values.group(noun)
			return group ? [...group.reserved.filter(value => values.fits(noun, value)), ...group.newAt(noun, 0), ...group.newAt(noun, 1)] : values.domain(noun).values
		}
		/** 一個存下來的地方試過的值：走過的，和存進去之前試過的（被條件擋掉的也算）。 */
		const attempts = (place: Place): readonly unknown[] => {
			const key = placeKey(place)
			const known = tried.get(key)
			if (known) return known
			const own = [...walked.get(key)?.seen ?? []]
			tried.set(key, own)
			const found = new Set(own)
			if (place.fields.length === 0 && partial.stored.has(key)) for (const value of (facts.sources.has(key) ? [] : values.domain(place.noun).values)) found.add(value)
			for (const { slots, compiled, source } of stores.get(key) ?? []) {
				if (source.by === 'places') {
					for (const slot of slots) for (const value of slotValues(slot)) {
						found.add(value)
						way(key, value, [[slot, value]])
					}
					continue
				}
				if (compiled) combine(slots, 2_000, (holes) => {
					const value = compiled.run({} as ExpressionUncertainInputs, holes)('stored')
					if (value !== UNKNOWN_VALUE) {
						found.add(value)
						way(key, value, slots.map(slot => [slot, holes.get(slot.name)]))
					}
					return false
				})
			}
			const all = [...found].filter(value => value !== null && value !== undefined)
			tried.set(key, all)
			return all
		}
		const slotValues = (slot: Slot): readonly unknown[] => slot.written ?? (slot.counted !== undefined ? [...counts.get(slot.counted)!.seen] : slot.from ? given(slot.from.noun) : attempts(slot.place!))
		/** 從兩端開始搭配：比大小的多半一下就兩邊都看到。`done` 回 true 就停。 */
		const combine = (slots: readonly Slot[], most: number, done: (holes: ReadonlyMap<string, unknown>) => boolean): void => {
			const lists = slots.map(slot => sorted(slotValues(slot)))
			let count = 0
			const go = (from: readonly (readonly unknown[])[], at: number, holes: ReadonlyMap<string, unknown>): boolean => {
				if (at === slots.length) return ++count > most || done(holes)
				return from[at]!.some(value => go(from, at + 1, new Map([...holes, [slots[at]!.name, value]])))
			}
			if (go(lists.map(list => list.length > 2 ? [list[0], list.at(-1)] : list), 0, new Map())) return
			if (lists.some(list => list.length > 2)) go(lists, 0, new Map())
		}
		return prepared.flatMap(({ comparison, index, found, compiled }): readonly Reason[] => {
			// 量詞裡的比較，清單一直是空的就不用看。
			if (comparison.items && comparison.scopes.some(scope => emptyAlways(scope))) return []
			let [yes, no] = [false, false]
			if (found && compiled && !stop()) combine(found.slots, MOST, (holes) => {
				const holds = truthOf(compiled.run({} as ExpressionUncertainInputs, holes)('holds'))
				if ((holds === true && !yes) || (holds === false && !no)) {
					// 擋住操作的比較自己試過就好；主張和 `effect` 裡的，那一次要真的做得到。
					const own = found.slots.map(slot => [slot, holes.get(slot.name)] as const)
					if (triedFully(comparison.claim !== undefined || isStored(comparison) ? own : own.filter(([slot]) => slot.from === undefined))) {
						yes ||= holds === true
						no ||= holds === false
					}
				}
				return (yes && no) || stop()
			})
			if (yes && no) return []
			const nouns = [...new Set(partial.reads(comparison).map(place => place.noun))].sort()
			return [{ code: 'threshold_not_reached', ...comparison.context.at, ...(comparison.claim === undefined ? {} : { comparison: placeOf(facts, index) }), nouns }]
		})
	}
	const listsSeen = new Map<string, boolean>()
	const emptyAlways = (scope: Readonly<Record<string, unknown>>): boolean => typeof scope.list === 'string' && listsSeen.get(scope.list) === false
	for (const { comparison } of checks) for (const scope of comparison.scopes) if (typeof scope.list === 'string') listsSeen.set(scope.list, false)

	// ---- 當成不知道 ----
	type Known = Parameters<Coverage['masked']>[0]
	const hiddenReads = (comparison: Comparison, known: Known): readonly Place[] => partial.reads(comparison).filter(place => !(known && comparison.context.operation === known.operation && place.fields.length === 0 && comparison.context.given.has(place.noun) && known.nouns.has(place.noun)))
	/** `seen` 是走進來的定義，`work` 是展開了幾個節點：超過的 Predicate 整個當成不知道。 */
	const mask = (value: unknown, items: Item | undefined, context: Context, seen: readonly string[], known: Known, work = { nodes: 0 }): unknown => {
		if (Array.isArray(value)) return value.map(item => mask(item, items, context, seen, known, work))
		if (!isRecord(value) || isRecord(value.literal) || Object.hasOwn(value, 'state')) return value
		work.nodes++
		if (typeof value.predicate === 'string') {
			if (seen.includes(value.predicate)) return value
			return work.nodes > MOST_NODES ? truthHole('unknown') : mask(bodyOf(world, value.predicate), undefined, context, [...seen, value.predicate], known, work)
		}
		if (COMPARISON_OPS.has(value.op) && Array.isArray(value.args)) {
			const comparison: Comparison = { op: String(value.op), args: value.op === 'in' ? value.args.flat() as readonly unknown[] : value.args, items, scopes: [], context }
			if (hiddenReads(comparison, known).length > 0) {
				const decided = partial.decided(comparison)
				return decided === undefined ? truthHole('unknown') : decided ? ALWAYS : { op: 'not', args: [ALWAYS] }
			}
		}
		// 由 Predicate 算出的名詞，編譯時會換成原本的定義：先換成遮過的。
		const to = typeof value.noun === 'string' ? referenceOf(world, value, context.given) : undefined
		if (to?.kind === 'predicate' && !seen.includes(to.target)) return asValue(work.nodes > MOST_NODES ? truthHole('unknown') : mask(bodyOf(world, to.target), undefined, context, [...seen, to.target], known, work))
		const listed = readsList(value)
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mask(item, listed && key !== 'list' && key !== 'limit' ? enter(world, value, items) : items, context, seen, known, work)]))
	}
	/** 同一個名字在不同操作裡是不是參數，看這次給了什麼。 */
	const contextOf = (view: View): Context => ({
		given: new Set(view.given.keys()),
		operation: facts.parts.find(({ params }) => params.size > 0 && [...params].every(noun => view.given.has(noun)) && [...view.given.keys()].every(noun => params.has(noun)))?.operation.id,
		at: {},
	})
	const hidden = new Set([...partial.stored].map(key => key.split('/')[0]!))
	const maskedBut = (known: Known): Evaluator => {
	const bodies = new Map<string, Patched | undefined>()
	/** 決策表的欄讀到只試了幾個值的，整欄都不知道。 */
	const masked = createEvaluator(world, (view) => {
		const context = contextOf(view)
		const given = new Map([...view.given].map(([noun, value]) => [noun, partial.given(context, noun) && !(known?.operation === context.operation && known?.nouns.has(noun)) ? UNKNOWN_VALUE : value]))
		return { given, moment: { ...view.moment, nouns: new Map([...view.moment.nouns].map(([noun, value]) => [noun, hidden.has(noun) ? UNKNOWN_VALUE : value])) } }
	})
	const predicate: Evaluator['predicate'] = (id, view) => {
		const context = contextOf(view)
		const key = `${context.operation}/${[...context.given].sort().join()}/${id}`
		if (!bodies.has(key)) bodies.set(key, compilePatched(world, { predicates: { holds: mask(bodyOf(world, id), undefined, context, [id], known) }, holes: { unknown: BOOLEAN_HOLE } }))
		const compiled = bodies.get(key)
		return compiled ? truthOf(compiled.run(masked.inputs(compiled.closure, view))('holds')) : 'unknown'
	}
	return { ...masked, predicate }
	}
	return {
		called,
		watch: (view) => {
			watch(view)
			for (const [list, seen] of listsSeen) if (!seen) {
				const value = view.moment.nouns.get(list)
				if (value === undefined || value === UNKNOWN_VALUE || (Array.isArray(value) && value.length > 0)) listsSeen.set(list, true)
			}
		},
		missed,
		masked: maskedBut,
	}
}

/** 判斷式寫成布林的值。 */
const asValue = (condition: unknown): unknown => ({ op: 'if', condition, then: { literal: { type: 'boolean', value: true } }, else: { literal: { type: 'boolean', value: false } } })
const ALWAYS = Object.freeze({ op: 'eq', args: [{ literal: { type: 'boolean', value: true } }, { literal: { type: 'boolean', value: true } }] })
const mentions = (value: unknown, nouns: ReadonlySet<string>): boolean => Array.isArray(value) ? value.some(item => mentions(item, nouns)) : isRecord(value) && ((typeof value.noun === 'string' && nouns.has(value.noun)) || Object.values(value).some(item => mentions(item, nouns)))

const sorted = (values: readonly unknown[]): readonly unknown[] => [...values].sort((left, right) => {
	const [first, second] = [numberOf(left), numberOf(right)]
	if (first && second) return order(first, second)
	const [one, two] = [textOf(left), textOf(right)]
	return one < two ? -1 : one > two ? 1 : 0
})
/** 拿掉上下限。 */
const unbounded = (type: Readonly<Record<string, unknown>>): Record<string, unknown> => Object.fromEntries(Object.entries(type).filter(([key]) => key !== 'min' && key !== 'max'))
