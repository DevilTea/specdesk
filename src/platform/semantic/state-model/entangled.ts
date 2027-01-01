import { isRecord } from '../../../domain/validation'
import type { Comparison, Context, Facts } from './facts'
import { partParents, storedPart } from './facts'
import type { ExpressionWorld } from '../expression-world'
import { fieldValueType, type StoredFieldType } from '../noun-type'
import { isNumeric } from './numbers'
import type { PartialValues } from './taint'
import { placeKey, type Place } from './terms'
import type { Values } from './values'

/**
 * 這次給的值，和別的「只試了幾個值」的值之間有推不出來的關係（17 §5.1〔共識：D566〕）。
 *
 * 一個存進去之前試過的值，被條件擋掉時照樣算看過：擋掉它的條件是對的（`q ≤ 100`）。可是擋掉它的也可能只是另一個參數沒試到剛好的那一個（`b = a + 500` 而 `b` 沒有試 4599），這時不能算。
 * 關係都是加減、乘上固定的數時，剛好的那一個換算得出來（`linked.ts`），都試過了，不用再看。有一個換算不出來（兩個值相乘、`if`），或太多、沒有全部留下來時，連得到它的值都要另外確認：
 * 真的做過，或別的都不知道時也一定做不到。
 */
export function entangledValues(world: ExpressionWorld, facts: Facts, values: Values, partial: PartialValues): (operation: string, nouns: Iterable<string>) => boolean {
	const parents = new Map<string, string>()
	const unclear = new Set<string>()
	const root = (key: string): string => {
		let at = key
		while (parents.has(at) && parents.get(at) !== at) at = parents.get(at)!
		return at
	}
	const keyOf = (place: Place, context: Context): string => context.given.has(place.noun) && place.fields.length === 0 ? `given ${context.operation}/${place.noun}` : placeKey(place)
	const join = (keys: readonly string[], known: boolean) => {
		const [first, ...rest] = keys
		if (first === undefined) return
		for (const key of rest) parents.set(root(key), root(first))
		if (!known) unclear.add(first)
	}
	const numeric = (place: Place): boolean => isNumeric(fieldValueType(place.type as StoredFieldType | undefined, world.lists))
	for (const comparison of facts.comparisons) {
		// 主張和 `effect` 裡的比較擋不住操作。
		if (comparison.claim !== undefined || isStored(comparison)) continue
		const reads = partial.reads(comparison)
		join(reads.map(place => keyOf(place, comparison.context)), !reads.some(numeric) || values.derived(comparison))
	}
	for (const [key, sources] of facts.sources) if (partial.stored.has(key)) for (const source of sources) {
		const from = partParents(facts, storedPart(world, source), source.context).map(({ place }) => place).filter(place => source.context.given.has(place.noun) ? partial.given(source.context, place.noun) : partial.stored.has(placeKey(place)))
		const known = source.by === 'places' ? !source.computed : values.derived({ op: 'eq', args: [source.value, { literal: { type: 'integer', value: '0' } }], items: source.items, scopes: [], context: source.context })
		join([key, ...from.map(place => keyOf(place, source.context))], known || !numeric(facts.places.get(key)!))
	}
	const roots = new Set([...unclear].map(root))
	return (operation, nouns) => roots.size > 0 && [...nouns].some(noun => roots.has(root(`given ${operation}/${noun}`)))
}

/** 寫在 `effect` 裡、不決定選到哪個結果的。 */
export const isStored = ({ context }: Comparison): boolean => isRecord(context.at) && context.at.noun !== undefined
