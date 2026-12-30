import { isRecord } from '../../../domain/validation'
import type { ExpressionWorld } from '../expression-world'
import { refReferences } from '../noun-type'
import { readPlaces, type Facts, type Source } from './facts'
import { identifies } from './subjects'
import { nounPlace, placeKey, type Item, type Place } from './terms'

/**
 * 哪些地方的值會拿去比（17 §5.1「要放幾個主體」〔共識：D585 (4)〕）。`fresh` 挑的值和它存進去的地方都沒有拿去比時，被誰挑走都看不出差別，不算用掉。
 *
 * **預設有比，看得出只是照抄過去才不算。** 照抄的只有：`effect` 直接存一個讀到的值，中間經過 `if` 的分支、`coalesce`、`record` 的欄位。其他讀到它的都算：條件、公式、Predicate、`definedBy`、決策表的欄、`choices` 的限制、主張和它的 `with`，逐筆的運算和集合的運算也是。
 * 照抄過去的地方由呼叫端接著看：存進去和拿來比的都連成一組（`values.ts`），一組裡有任何一個地方拿去比，整組都算。
 *
 * 三種不寫在運算式裡的比：
 *
 * - 指出主體的名詞：碰到的是不是同一個。
 * - `ref`：找它指的那一筆。
 * - 清單的識別欄位：存進去的和現有的有沒有重複。只存直接用 `fresh` 挑的值時不可能重複，不算。
 */
export function comparedPlaces(world: ExpressionWorld, facts: Facts, known: Iterable<Place>, isIdentity: (place: Place) => boolean): readonly Place[] {
	const found = new Map<string, Place>()
	const put = (places: readonly Place[]) => {
		for (const place of places) found.set(placeKey(place), place)
	}
	// `with` 的左邊是那次呼叫給的，不在運算式裡。
	for (const { args } of facts.comparisons) for (const arg of args) if (isRecord(arg) && typeof arg.with === 'string') put([nounPlace(world, arg.with)])
	for (const { source, context } of facts.sourced) put(readPlaces(world, facts, source, undefined, context))
	for (const { value, items, context, stored } of facts.bodies) {
		const read = (part: unknown, own: Item | undefined) => put(readPlaces(world, facts, part, own, context))
		if (stored) copied(value, items, read)
		else read(value, items)
	}
	const picked = freshPicks(facts)
	for (const place of known) {
		const identity = isIdentity(place) && (facts.sources.get(placeKey(place)) ?? []).some(source => !picked(source))
		if (identity || refReferences(place.type).length > 0 || (place.fields.length === 0 && identifies(world, place.noun))) put([place])
	}
	return [...found.values()]
}

/** 存進去的一個式子：照抄的略過，其他的部分交給 `read`。經過的公式、決策表另外列在 `bodies`、`sourced`，不在這裡看。 */
function copied(value: unknown, items: Item | undefined, read: (part: unknown, items: Item | undefined) => void): void {
	if (Array.isArray(value)) return value.forEach(item => copied(item, items, read))
	if (!isRecord(value) || Object.hasOwn(value, 'literal')) return
	if (isRecord(value.record)) return Object.values(value.record).forEach(item => copied(item, items, read))
	if (value.op === undefined && [value.noun, value.field, value.formula, value.output].some(item => typeof item === 'string')) return
	if (value.op === 'if') {
		read(value.condition, items)
		copied([value.then, value.else], items, read)
		return
	}
	if (value.op === 'coalesce') return copied(value.args, items, read)
	read(value, items)
}

/** 存進去的就是這個結果用 `fresh` 挑的那一個。 */
function freshPicks(facts: Facts): (source: Source) => boolean {
	const fresh = new Map(facts.parts.flatMap(({ operation, outcomes }) => outcomes.map(({ outcome }) => [`${operation.id}/${outcome.id}`, new Set((outcome.choices ?? []).filter(choice => choice.fresh).map(choice => choice.noun))] as const)))
	return source => source.by === 'value' && isRecord(source.value) && source.value.follow === undefined && typeof source.value.noun === 'string' && fresh.get(`${source.context.operation}/${source.context.outcome}`)?.has(source.value.noun) === true
}
