import { isRecord } from '../../../domain/validation'
import type { RuleClaim } from '../claim-format'
import { compiledName } from '../decision-table-compile'
import type { ExpressionWorld } from '../expression-world'
import { fieldValueType, refReferences, setElementType, type StoredFieldType, type StoredNounType } from '../noun-type'
import { amountsOf, factsOf, fixedValues, wholeParts, type Comparison, type Facts, type Part } from './facts'
import { numberOf, wholeText } from './numbers'
import { environmentEvents } from './parts'
import { ownerOf } from './subjects'
import { nounPlace, placeKey, type Item, type Place } from './terms'

/**
 * 哪些地方放的名字是同一組（17 §5.1「名字」）：互相比相等、存入、當 `with` 的值都連，`ref` 和它指的識別欄位也連。固定的值也記在它比過、存進去或一開始就在的那個地方，不管直接寫、寫在公式、`definedBy` 還是決策表的輸出裡（{@link fixedValues}）。
 */
export type NameLinks = Readonly<{
	/** 看過的每一個地方。 */
	known: ReadonlyMap<string, Place>
	has: (key: string) => boolean
	root: (key: string) => string
	/** 記下一個地方；放的不是名字時是 undefined。 */
	touch: (place: Place) => string | undefined
	join: (keys: readonly (string | undefined)[]) => void
	/** 和太多個算出來的固定的數比過、沒有全部列出來的地方。 */
	uncertain: ReadonlySet<string>
	/** 這個地方直接連到的固定的值。 */
	textsAt: (key: string) => ReadonlySet<string>
	/** 連在一起的每一組。 */
	members: () => ReadonlyMap<string, readonly string[]>
}>

export function nameKind(world: ExpressionWorld, type: StoredFieldType | StoredNounType | undefined): 'text' | 'integer' | undefined {
	if (type?.type === 'set') return typeof type.of === 'string' ? undefined : nameKind(world, setElementType(type, world.universe, world.lists) as StoredFieldType | undefined)
	const own = fieldValueType(type as StoredFieldType | undefined, world.lists)
	return own?.type === 'text' || own?.type === 'integer' ? own.type : undefined
}

/** 一個值裡的每一個純量，和它的型別、放在哪裡（`placeKey`）。 */
export function eachScalar(world: ExpressionWorld, type: StoredNounType | StoredFieldType | undefined, value: unknown, key: string, seen: (type: StoredFieldType | undefined, value: unknown, key: string) => void): void {
	if (value === null || value === undefined || !type) return
	const own = fieldValueType(type as StoredFieldType, world.lists)
	if (own?.type === 'list') for (const row of Array.isArray(value) ? value : []) eachScalar(world, { type: 'record', fields: own.fields } as unknown as StoredNounType, row, key, seen)
	else if (own?.type === 'record') for (const field of own.fields) eachScalar(world, field.type, isRecord(value) ? value[compiledName(field.id)] : undefined, `${key}/${field.id}`, seen)
	else if (own?.type === 'set') {
		const element = setElementType(own, world.universe, world.lists)
		for (const item of Array.isArray(value) ? value : []) eachScalar(world, element as StoredFieldType, item, key, seen)
	}
	else seen(own as StoredFieldType | undefined, value, key)
}

/** 沒有單位的小數：能和整數比相等，5 和 5.0 是同一個值；其他的型別都不能和整數比（11 §2）。 */
export const isDecimal = (world: ExpressionWorld, type: Place['type']): boolean => fieldValueType(type as StoredFieldType | undefined, world.lists)?.type === 'decimal'

/** `nouns` 是要看起始值的名詞。`decimals` 時小數也連：不當成名字，只看整數和誰有關。 */
export function linkNames(world: ExpressionWorld, facts: Pick<Facts, 'comparisons' | 'sources' | 'places' | 'parents' | 'placesOf'>, nouns: Iterable<string>, initial: (noun: string) => unknown, decimals = false): NameLinks {
	const parentOf = new Map<string, string>()
	const known = new Map<string, Place>()
	const texts = new Map<string, Set<string>>()
	const uncertain = new Set<string>()
	const noteText = (keys: Iterable<string>, text: unknown) => {
		if (typeof text === 'string') for (const key of keys) texts.set(key, (texts.get(key) ?? new Set()).add(text))
	}
	const root = (key: string): string => {
		let at = key
		while (parentOf.get(at) !== at) at = parentOf.get(at)!
		return at
	}
	const touch = (place: Place): string | undefined => {
		if (nameKind(world, place.type) === undefined && !(decimals && isDecimal(world, place.type))) return undefined
		const key = placeKey(place)
		if (!parentOf.has(key)) {
			parentOf.set(key, key)
			known.set(key, place)
			for (const target of place.type?.type === 'ref' ? [place.type.list] : place.type?.type === 'set' ? refReferences(place.type).map(item => item.target) : []) {
				const list = world.noun(target)?.type
				const identity = list?.type === 'list' ? list.fields.find(field => field.id === list.identity) : undefined
				if (identity) join([key, touch({ noun: target, fields: [identity.id], type: identity.type })])
			}
		}
		return key
	}
	const join = (keys: readonly (string | undefined)[]) => {
		const [first, ...rest] = keys.filter(key => key !== undefined)
		for (const key of rest) parentOf.set(root(key), root(first!))
	}
	const literals = (value: unknown, items: Item | undefined, context: Comparison['context'], keys: readonly string[]) => {
		const kinds = (kind: 'text' | 'integer') => keys.filter(key => nameKind(world, known.get(key)!.type) === kind)
		for (const { type, value: item } of fixedValues(world, value, items, context.given)) if (type === 'text') noteText(kinds(type), item)
		const integers = kinds('integer')
		if (integers.length === 0) return
		// 小數、金額和算出來的數，換得成整數的才可能相等。
		const numbers = [...fixedValues(world, value, items, context.given).flatMap(item => ['integer', 'decimal', 'money'].includes(String(item.type)) ? numberOf(item.value) ?? [] : []), ...(Array.isArray(value) ? value : [value]).flatMap((item) => {
			const { found, many } = amountsOf(world, item, context.given)
			if (many) for (const key of integers) uncertain.add(key)
			return found
		})]
		for (const number of numbers) noteText(integers, wholeText(number))
	}

	for (const noun of nouns) eachScalar(world, world.noun(noun)?.type, initial(noun), noun, (type, value, key) => {
		if (type?.type === 'text' || type?.type === 'integer') noteText([key], value)
	})
	const operands = (value: unknown, items: Item | undefined, context: Comparison['context']) => facts.parents(value, items, context).map(item => item.place)
	const linkParts = (parts: readonly Part[], context: Comparison['context']) => {
		const written = parts.flatMap(part => part.written)
		const keys = [...parts.flatMap(part => part.places), ...written.flatMap(({ value, items }) => operands(value, items, context))].map(touch).filter(key => key !== undefined)
		join(keys)
		for (const { value, items } of written) literals(value, items, context, keys)
	}
	for (const comparison of facts.comparisons) {
		const { args, items, context } = comparison
		// 整筆 `record`、整份清單的比較：一個欄位一個欄位連。
		const whole = wholeParts(world, facts, comparison)
		if (whole.length > 0) {
			for (const parts of whole) linkParts(parts, context)
			continue
		}
		// `count` 的 `where` 裡的比較另外列在 `comparisons`，不和外面比的數連在一起。
		const keys = args.flatMap(arg => operands(arg, items, context)).map(touch).filter(key => key !== undefined)
		join(keys)
		literals(args, items, context, keys)
	}
	for (const [key, sources] of facts.sources) {
		const own = touch(facts.places.get(key)!)
		if (own === undefined) continue
		for (const source of sources) {
			const from = source.by === 'places' ? source.places : facts.parents(source.value, source.items, source.context).filter(item => !item.arithmetic).map(item => item.place)
			join([own, ...from.map(touch)])
			if (source.by === 'value') literals(source.value, source.items, source.context, [own])
			else for (const { value, items } of source.written) literals(value, items, source.context, [own])
		}
	}
	return {
		known,
		has: key => parentOf.has(key),
		root,
		touch,
		join,
		uncertain,
		textsAt: key => texts.get(key) ?? new Set(),
		members: () => {
			const found = new Map<string, string[]>()
			for (const key of parentOf.keys()) found.set(root(key), [...found.get(root(key)) ?? [], key])
			return found
		},
	}
}

/** 整份規格的操作和環境事件，和現在問的這一條主張，把哪些地方連成一組；和主張相不相關（§6）都算（17 §1.1）。 */
function wholeLinks(world: ExpressionWorld, claim: RuleClaim, initial: (noun: string) => unknown): NameLinks {
	const nouns = new Map(world.nouns().filter(({ deleted }) => !deleted).map(({ id }) => [id, { point: 'claim' } as const]))
	const of = (kind: string) => world.resources.filter(item => item.kind === kind && !item.deleted).map(({ id }) => id)
	const facts = factsOf(world, {
		nouns,
		operations: new Map(of('operation').map(id => [id, { point: 'claim' } as const])),
		environment: of('lifecycle').flatMap(id => environmentEvents(world, id)),
	}, claim)
	return linkNames(world, facts, nouns.keys(), initial, true)
}

/**
 * 存下來、和 `fresh` 挑的這個名詞有關的名詞和欄位：現在存著的值也要避開，文字和整數都是（17 §1.1〔共識：D587 (13)〕）。怎麼算有關和 {@link writtenTexts} 一樣。和整數連在一起的小數也算，5.0 就是 5。
 */
export function relatedPlaces(world: ExpressionWorld, claim: RuleClaim): (noun: string) => readonly Place[] {
	let links: NameLinks | undefined
	const found = new Map<string, readonly Place[]>()
	return (noun) => {
		links ??= wholeLinks(world, claim, () => undefined)
		const key = links.touch(nounPlace(world, noun))
		if (key === undefined) return []
		const at = links.root(key)
		if (!found.has(at)) found.set(at, (links.members().get(at) ?? []).map(item => links!.known.get(item)!).filter(place => ownerOf(world, place.noun).kind !== 'none'))
		return found.get(at)!
	}
}

/**
 * 規格裡寫出來、和這個名詞有關的文字：用不完的文字的 `fresh` 不會挑到（17 §1.1〔共識：D556 (3)、D585 (7)〕）。
 *
 * 看整份規格的操作和環境事件，和主張相不相關（§6）都算：會不會挑到，不因為問了哪一條主張、篩掉了什麼而不同。主張的比較只算現在問的這一條。
 */
export function writtenTexts(world: ExpressionWorld, claim: RuleClaim, initial: (noun: string) => unknown): (noun: string) => ReadonlySet<string> {
	const links = wholeLinks(world, claim, initial)
	const found = new Map<string, Set<string>>()
	return (noun) => {
		const key = links.touch(nounPlace(world, noun))
		if (key === undefined) return new Set()
		const at = links.root(key)
		if (!found.has(at)) found.set(at, new Set((links.members().get(at) ?? []).flatMap(item => [...links.textsAt(item)])))
		return found.get(at)!
	}
}
