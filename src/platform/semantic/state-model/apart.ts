import { isRecord } from '../../../domain/validation'
import { claimSubjects, type RuleClaim } from '../claim-format'
import type { ExpressionWorld } from '../expression-world'
import { listChange } from '../list-map'
import { INITIAL_FIELD, OUTSIDE_FIELD } from '../noun-state'
import { nounUses } from '../operation-returns'
import { comparedParts, givenRead, partComputes, partParents, storedPart, type Facts } from './facts'
import { flowsOf } from './flows'
import { isDecimal, linkNames, nameKind, type NameLinks } from './links'
import { operationParts } from './parts'
import { limited, wordKind, type Relevant } from './relevant'
import { creatorsOf, identifies, lifecycleSubject, mayRunOut, ownerOf } from './subjects'
import { nounPlace, placeKey, visit, type Place } from './terms'

/** 把兩邊的值合在一起看的集合運算，也是拿來比：`isEmpty(intersect(a, b))`。這些不在 `comparisons` 裡。 */
const SET_OPS: ReadonlySet<unknown> = new Set(['union', 'intersect', 'difference', 'unionOver', 'intersectOver'])

/**
 * 結論靠「不同的整數編號之間當成不會重複」的，是哪幾種編號（17 §5.3〔共識：D559、D587 (7)〕）；沒有時是空的。用不完的整數 `fresh` 會避開別種編號用過的值，可是各自遞增的編號實際上會撞號。下面任何一種都算，不看結論有沒有真的靠它；**看不出來的都列**，少列會把不能證明的說成證明：
 *
 * 1. 挑的編號和值不會流過來的另一個來源（名詞、清單的欄位、參數）連成一串：拿來比過、存進同一個地方。`for` 只負責連，不算來源。
 * 2. 挑的編號和規格寫死的、或算出來的數比，而那個數可能先被別種編號占住：別的清單一開始就有的識別值，或同一次呼叫的參數、別的清單和主體會存進去的。
 * 3. 挑不挑得到某一個值看得出來（`sought`）：有關的名詞、和主張無關的清單占住它，都可能走不到。
 */
export function apartNumbers(world: ExpressionWorld, facts: Facts, relevant: Pick<Relevant, 'nouns'>, claim: RuleClaim, names: Readonly<{
	links: NameLinks
	fresh: ReadonlySet<string>
	/** 這一組寫出來、合這個名詞的型別的數；有太多、沒有全部列出來時是 `many`。 */
	written: (noun: string) => readonly string[] | 'many'
	/** 名詞的起始值。 */
	start: (noun: string) => unknown
	/** 一開始的資料裡，這個地方放的整數；不知道有哪些時是 undefined。 */
	initial: (place: Place) => readonly string[] | undefined
	/** 整份規格的整數識別欄位。 */
	identities: readonly Place[]
	sought: (noun: string) => boolean
}>): readonly string[] {
	const { links, fresh } = names
	const flows = flowsOf(world)
	const isInteger = (place: Place) => nameKind(world, place.type) === 'integer'
	// 值用得完的（D556）用過哪些都記著，不靠這個前提。
	const picks = [...fresh].filter(noun => isInteger(nounPlace(world, noun)) && !mayRunOut(world, noun))
	if (picks.length === 0) return []
	const taken = new Set(facts.parts.flatMap(({ params, outcomes }) => [...params, ...outcomes.flatMap(({ outcome }) => (outcome.choices ?? []).map(choice => choice.noun))]))
	const onlyLinks = new Set(claimSubjects(claim.claim).filter(noun => !taken.has(noun)))
	/** 值可能一樣的都算：整數，和能等於整數的小數（D587 (13)）。 */
	const isNumber = (place: Place) => isInteger(place) || isDecimal(world, place.type)

	// `links` 不連小數，也不看集合運算；這裡要連，不然會漏。另外建一份，不動拿來分組的那一份。
	const wide = linkNames(world, facts, relevant.nouns.keys(), names.start, true)
	for (const { value, items, context } of facts.bodies) visit(world, value, items, (node, own) => {
		if (SET_OPS.has(node.op)) wide.join(facts.parents(node, own, context).map(({ place }) => wide.touch(place)))
	})
	const both = [links, wide].map(from => ({ from, members: from.members() }))
	const keysWith = (place: Place): readonly string[] => [...new Set(both.flatMap(({ from, members }) => from.has(placeKey(place)) ? members.get(from.root(placeKey(place))) ?? [] : []))]
	/** 和算出來的數（`count`、加減）比過、存過的地方：那個數可能剛好是任何一個，也沒有寫在哪裡。讀不到別的、算得出是哪幾個的不算，那些當成寫死的。 */
	const computed = new Set<string>()
	for (const comparison of facts.comparisons) for (const parts of comparedParts(world, facts, comparison)) if (parts.some(part => partComputes(world, part, comparison.context))) {
		for (const { place } of parts.flatMap(part => partParents(facts, part, comparison.context))) computed.add(placeKey(place))
	}
	for (const [key, sources] of facts.sources) if (sources.some(source => partComputes(world, storedPart(world, source), source.context))) computed.add(key)
	const placeAt = (key: string): Place => links.known.get(key) ?? wide.known.get(key)!

	const found = new Map<string, string>()
	/** 值會流來流去的是同一種編號，只寫一個：清單的識別欄位、`fresh` 挑的、存下來的，再來才是參數。 */
	const note = (place: Place): void => {
		const group = flows.groupAt(place)
		const identity = new Set(names.identities.map(placeKey))
		const shown = group.find(item => identity.has(placeKey(item))) ?? group.find(item => item.fields.length === 0 && fresh.has(item.noun)) ?? group.find(item => ownerOf(world, item.noun).kind !== 'none') ?? place
		const key = group.map(placeKey).sort().join(' ')
		if (!found.has(key)) found.set(key, placeKey(shown))
	}
	for (const noun of picks) {
		const own = nounPlace(world, noun)
		const flow = new Set(flows.groupAt(own).map(placeKey))
		const keys = keysWith(own)
		const chain = keys.map(placeAt).filter(isNumber)
		const others = chain.filter(place => !flow.has(placeKey(place)) && !(place.fields.length === 0 && onlyLinks.has(place.noun)))
		// 串裡有小數時，它比過的數不在這一組寫出來的裡面，和算出來的數一樣，當成什麼數都可能。
		const written = chain.some(place => !isInteger(place)) || keys.some(key => computed.has(key)) ? 'many' : names.written(noun)
		const sought = names.sought(noun)
		// 挑不挑得到看得出來時，要的可能是任何一個數，先被別種編號挑走的也算。
		const holders = written.length === 0 && !sought ? [] : holdersOf(noun).filter(({ place, free }) => !flow.has(placeKey(place)) && (sought || free || holds(place, written)))
		if (others.length === 0 && holders.length === 0 && !sought) continue
		for (const place of [own, ...others, ...holders.map(item => item.place)]) note(place)
	}
	return [...found.values()].sort()

	/** `fresh` 挑這個名詞時要避開、可能放著寫死的那個數的地方；`free` 是什麼值都放得進去。 */
	function holdersOf(noun: string): readonly Readonly<{ place: Place; free: boolean }>[] {
		const beside = facts.parts.flatMap(parts => parts.outcomes.filter(({ outcome }) => outcome.choices?.some(choice => choice.noun === noun && choice.fresh)).flatMap((outcome) => {
			const read = givenRead(facts, relevant, parts)
			return [...parts.params, ...(outcome.outcome.choices ?? []).map(choice => choice.noun)].filter(item => item !== noun && (limited(outcome, noun) || read.has(item) || identifies(world, item)))
		}))
		const subjects = world.nouns().filter(({ id, deleted }) => !deleted && creatorsOf(world, id).length > 0).map(({ id }) => id)
		return [
			...[...new Set(beside)].map(item => ({ place: nounPlace(world, item), free: true })),
			...subjects.map(item => ({ place: nounPlace(world, item), free: !onlyPicked(world, item) })),
			...names.identities.map(place => ({ place, free: !onlyStoresPicked(world, place) })),
		].filter(({ place }) => wordKind(world, place.type) === 'integer')
	}
	/** 只放 `fresh` 挑的值的地方：一開始就有，或挑的時候指定了同一個數。 */
	function holds(place: Place, written: readonly string[] | 'many'): boolean {
		const initial = place.fields.length === 0 ? [] : names.initial(place)
		const texts = keysWith(place).flatMap(key => [...links.textsAt(key), ...wide.textsAt(key)])
		return initial === undefined || [...initial, ...texts].some(value => written === 'many' || written.includes(value))
	}
}

/** 建立這種主體的每一個結果，名字都是用 `fresh` 挑的。 */
const onlyPicked = (world: ExpressionWorld, subject: string): boolean => creatorsOf(world, subject).every(operation => operationParts(world, operation)?.outcomes.every(({ outcome }) => outcome.creates === undefined || lifecycleSubject(world, outcome.creates) !== subject || (outcome.choices ?? []).some(choice => choice.noun === subject && choice.fresh)) ?? false)

/** 這個識別欄位只會放同一步用 `fresh` 挑的值（起始值另外看）。看不出來的都不算。 */
function onlyStoresPicked(world: ExpressionWorld, { noun, fields }: Place): boolean {
	const data = world.noun(noun)?.data
	const [identity, ...deeper] = fields
	if (!data || !Object.hasOwn(data, INITIAL_FIELD) || data[OUTSIDE_FIELD] !== undefined || identity === undefined || deeper.length > 0) return false
	return [...nounUses(world).changes.get(noun) ?? []].every(operation => operationParts(world, operation)?.outcomes.every(({ outcome, changes }) => {
		const effects = changes.get(noun)
		const picked = (value: unknown) => isRecord(value) && value.follow === undefined && (outcome.choices ?? []).some(choice => choice.fresh && choice.noun === value.noun)
		return effects === undefined || (effects.length > 0 && effects.every(({ entry }) => {
			const change = listChange(entry)
			return change !== undefined && !Object.hasOwn(change.change?.set ?? {}, identity) && change.add.every(item => isRecord(item) && isRecord(item.record) && picked(item.record[identity]))
		}))
	}) ?? false)
}
