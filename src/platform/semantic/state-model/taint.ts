import { isRecord } from '../../../domain/validation'
import type { ExpressionWorld } from '../expression-world'
import { OUTSIDE_FIELD } from '../noun-state'
import { fieldValueType, mayLack, type StoredFieldType } from '../noun-type'
import { nounUses } from '../operation-returns'
import { exactPlace, isSetting, partParents, readPlaces, storedPart, type Comparison, type Context, type Facts, type Source } from './facts'
import { boundsOf, isNumeric, numberOf, plus, spanOf, times, whole, ZERO, type Linear, type Rational } from './numbers'
import { ownerOf } from './subjects'
import { placeKey, type Place } from './terms'
import { fitsText, textFormat } from './texts'
import { placesIn, valuesAt, type Values } from './values'

/**
 * 哪些值「只試了幾個」，哪些比較讀到它們（17 §5.1「只試了幾個值的，比較的兩邊都要看過」〔共識：D566〕）。
 */
export type PartialValues = Readonly<{
	/** 這次給的（參數、挑的值）只試了幾個。 */
	given: (context: Context, noun: string) => boolean
	/** 存下來的：外面決定的、沒寫起始值的，或存進來的值只試了幾個的。 */
	stored: ReadonlySet<string>
	reads: (comparison: Comparison) => readonly Place[]
	/** 型別已經決定的真假；沒有決定的是 undefined。 */
	decided: (comparison: Comparison) => boolean | undefined
}>

export function partialValues(world: ExpressionWorld, facts: Facts, values: Values, unread: (operation: string, noun: string) => boolean): PartialValues {
	const unfinished = (noun: string): boolean => !values.tried(noun)
	const given: PartialValues['given'] = ({ operation }, noun) => unfinished(noun) && (operation === undefined || (!unread(operation, noun) && !values.settled(operation, noun)))
	const stored = new Set<string>()
	const changes = nounUses(world).changes
	for (const { id } of world.nouns()) {
		if (ownerOf(world, id).kind === 'none' || isSetting(world, id)) continue
		const open = world.noun(id)!.data[OUTSIDE_FIELD] === 'free' || values.initial(id) === undefined
		if (open && unfinished(id)) stored.add(id)
	}
	const isGiven = (context: Context, place: Place) => context.given.has(place.noun) && place.fields.length === 0
	// 只和不會變的數比的參數，存起來之後就不是了：`settled` 已經排除。
	for (let grown = true; grown;) {
		grown = false
		for (const [key, sources] of facts.sources) {
			if (stored.has(key) || values.group(key)) continue
			if (!sources.some(source => partParents(facts, storedPart(world, source), source.context).some(({ place }) => isGiven(source.context, place) ? given(source.context, place.noun) : stored.has(placeKey(place))))) continue
			stored.add(key)
			grown = true
		}
	}
	const reads: PartialValues['reads'] = ({ args, items, context }) => readPlaces(world, facts, args, items, context).filter((place) => {
		const by = args.find(arg => isRecord(arg) && arg.with === place.noun) as Readonly<{ operation?: string }> | undefined
		if (by) return given({ ...context, operation: by.operation }, place.noun)
		return isGiven(context, place) ? given(context, place.noun) : stored.has(placeKey(place))
	})

	// ---- 型別已經決定的 ----
	const rangeOf = (type: Place['type']) => {
		const own = fieldValueType(type as StoredFieldType | undefined, world.lists)
		return isNumeric(own) ? boundsOf(own) : { min: undefined, max: undefined }
	}
	/** 存進來的每一個來源，讀到的地方各自任取；只看一層。看不出來的用自己的型別。 */
	const originsOf = (place: Place): readonly (Linear | 'type')[] => {
		const key = placeKey(place)
		const data = world.noun(place.noun)?.data
		if (values.bounds.has(key) || data?.[OUTSIDE_FIELD] !== undefined || values.initial(place.noun) === undefined || !changes.has(place.noun)) return ['type']
		const initial = valuesAt(values.initial(place.noun), place.fields).flatMap(value => numberOf(value) ?? []).map((constant): Linear => ({ constant, terms: new Map() }))
		const from = (facts.sources.get(key) ?? []).map((source, index): Linear | 'type' => {
			const found = sourceLinear(source)
			// 兩個存下來的名詞各自任取：同一個參數也不當成同一個值。
			return found ? { constant: found.constant, terms: new Map([...found.terms].map(([term, by]) => [`${term}#${key}#${index}`, by])) } : 'type'
		})
		return from.includes('type') ? ['type'] : [...initial, ...from]
	}
	const sourceLinear = (source: Source): Linear | undefined => {
		if (source.by === 'places') {
			const [place] = source.places
			return source.places.length === 1 && !source.computed && place ? { constant: ZERO, terms: new Map([[placeKey(place), whole(1)]]) } : undefined
		}
		return values.linear({ args: [source.value, { literal: { type: 'integer', value: '0' } }], items: source.items, context: source.context })
	}
	/** 和寫死的文字比相等，那個字放不進這個型別：一定不相等（17 §5.1〔共識：D564 (5)〕）。 */
	const misfit = ({ op, args, items, context }: Comparison): boolean | undefined => {
		if (op !== 'eq' && op !== 'neq') return undefined
		const written = args.flatMap(arg => isRecord(arg) && isRecord(arg.literal) && typeof arg.literal.value === 'string' ? [arg.literal.value] : [])
		const [place] = args.flatMap(arg => exactPlace(world, arg, items, context) ?? [])
		const format = place && textFormat(world, place.type)
		return written.length === 1 && format && place.type?.type !== 'set' && !mayLack(place.type!) && !fitsText(format, written[0]!) ? op === 'neq' : undefined
	}
	const decided: PartialValues['decided'] = (comparison) => {
		const found = values.linear(comparison)
		if (!found) return misfit(comparison)
		const { context } = comparison
		const types = new Map<string, Place>()
		for (const place of facts.places.values()) types.set(placeKey(place), place)
		for (const { id, type } of world.nouns()) for (const place of placesIn({ noun: id, fields: [], type })) types.set(placeKey(place), place)
		const range = (term: string) => rangeOf(types.get(term.split('#')[0]!.split('@')[0]!)?.type)
		let options: readonly Linear[] = [{ constant: found.constant, terms: new Map() }]
		for (const [term, by] of found.terms) {
			const place = types.get(term.split('@')[0]!)
			const own: readonly (Linear | 'type')[] = !place || isGiven(context, place) || comparison.args.some(arg => isRecord(arg) && arg.with === place.noun) ? ['type'] : originsOf(place)
			if (own.length * options.length > 256) return undefined
			options = options.flatMap(option => own.map((source): Linear => source === 'type'
				? { constant: option.constant, terms: new Map([...option.terms, [term, by]]) }
				: { constant: plus(option.constant, times(source.constant, by)), terms: new Map([...option.terms, ...[...source.terms].map(([key, item]) => [`${key}#${term}`, times(item, by)] as const)]) }))
		}
		const answers = new Set(options.map(option => truthFor(comparison.op, spanOf(option, range))))
		const [only] = answers
		return answers.size === 1 ? only : undefined
	}
	return { given, stored, reads, decided }
}

/** 左邊減右邊在這個範圍裡時，比較的真假是不是只有一種。 */
function truthFor(op: string, { min, max }: Readonly<{ min: Rational | undefined; max: Rational | undefined }>): boolean | undefined {
	const [above, below] = [min !== undefined && min.top > 0n, max !== undefined && max.top < 0n]
	const [least, most] = [min !== undefined && min.top >= 0n, max !== undefined && max.top <= 0n]
	const same = least && most
	switch (op) {
		case 'lt': return below ? true : least ? false : undefined
		case 'lte': return most ? true : above ? false : undefined
		case 'gt': return above ? true : most ? false : undefined
		case 'gte': return least ? true : below ? false : undefined
		case 'eq': return same ? true : above || below ? false : undefined
		case 'neq': return same ? false : above || below ? true : undefined
		default: return undefined
	}
}
