import { isRecord } from '../../../domain/validation'
import { claimSubjects, type RuleClaim } from '../claim-format'
import type { ExpressionWorld } from '../expression-world'
import { listChange, wholeFormula } from '../list-map'
import { fieldValueType, refReferences, type StoredFieldType } from '../noun-type'
import { comparedPlaces } from './compared'
import { factsOf } from './facts'
import { alwaysFits } from './fits'
import { flowsOf } from './flows'
import { linkNames, nameKind, relatedPlaces } from './links'
import { environmentEvents, guardReads, operationParts, type EnvironmentEvent, type OperationParts, type OutcomePart } from './parts'
import { INITIAL_FIELD, OUTSIDE_FIELD } from '../noun-state'
import { nounUses } from '../operation-returns'
import { lifecycleTriggers } from '../operation-lifecycle'
import type { Reads } from './reads'
import { claimSubjectsOf, creatorsOf, environmentTouches, lifecycleSubject, mayRunOut, operationTouches, ownerOf, type ClaimSubjects } from './subjects'
import { nounPlace, placeKey } from './terms'
import { identitiesOf, isIdentity, numericPlaces } from './values'

/**
 * 哪些算相關（17 §6〔共識：D555〕）：從主張讀到的名詞和 Lifecycle、`happens` 的操作開始，照第 1 到 8 點反覆加，直到不再變多。和主張無關的篩掉的是**值**，不是碰到了誰。
 *
 * 多放只是多走一些狀態，少放會說錯結論，所以看不出來的都放。`eventually` 和保證（`mustRun`）另外要放的不在這裡（4b）。
 */
export type RelevantPoint = 'claim' | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8
/** 第一次是因為第幾點放進來的，和從哪一個放進來的（主張直接讀到的沒有）。 */
export type RelevantWhy = Readonly<{ point: RelevantPoint; from?: string | undefined }>

export type Relevant = Readonly<{
	claim: ClaimSubjects
	/** 要放值的名詞，包括由定義算出的（它的值照公式算）。 */
	nouns: ReadonlyMap<string, RelevantWhy>
	lifecycles: ReadonlyMap<string, RelevantWhy>
	operations: ReadonlyMap<string, RelevantWhy>
	/** 相關的 Lifecycle 的環境事件。 */
	environment: readonly EnvironmentEvent[]
	/** 要放進來的主體：主張說的、相關的資料所屬的，和相關的操作、環境事件碰到的。沒有放值的也在。 */
	subjects: ReadonlyMap<string, RelevantWhy>
	/** 相關的操作會改、和主張無關、值不放的名詞。 */
	unplaced: ReadonlySet<string>
	/** 哪幾種值，被別人用掉就看得出來（{@link spentIn}）。 */
	spent: ReadonlySet<SpentKind>
	/** 哪幾種值，挑不到某一個就看得出來：`spent` 的，和 `reachability` 的，因為 `for` 的每一組、主張說的每一個主體都要走得到（D585 (7)）。 */
	sought: ReadonlySet<SpentKind>
	/** `invariant`、`absence` 裡，`fresh` 挑的要是某個指定的值時才會錯的那幾個名詞（{@link pinnedPicks}）：值被有關的名詞占住就挑不到，不能換成別的。 */
	pinned: ReadonlySet<string>
	/** 該寫 `per` 而沒有寫的名詞（§1.1「什麼時候要寫」）：主張牽連到的，和 `happens` 的操作看不出碰到誰時它碰到的。有任何一個就不往下查。 */
	ownerMissing: ReadonlySet<string>
}>

export function relevantTo(world: ExpressionWorld, claim: RuleClaim): Relevant {
	let found = spreadFrom(world, claim, new Map())
	for (;;) {
		const pinned = pinnedPicks(world, claim, found)
		const related = relatedOf(world, claim, found, pinned)
		if (related.size === 0) return { ...found, pinned }
		found = spreadFrom(world, claim, new Map([...found.related, ...related]))
	}
}

/** 相關的操作用 `fresh` 挑的、用不完的名詞。 */
const freshPicks = (world: ExpressionWorld, found: Spread): readonly string[] => [...new Set([...found.operations.keys()].flatMap(id => operationParts(world, id)?.outcomes ?? []).flatMap(({ outcome }) => outcome.choices ?? []).filter(({ noun, fresh }) => fresh && spentKind(world, world.noun(noun)?.type) !== undefined && !mayRunOut(world, noun)).map(({ noun }) => noun))]

/**
 * `invariant`、`absence` 的反例平常可以把挑到的值換成一個全新的，挑不到哪一個沒有差別。指定了某個值、和挑的連成一組時不能換（D587 (13)）：寫死的整數、拿去算或和算出來的數比的整數、`for` 的值、主張說的主體、`fixed` 和沒寫的起始值。寫死的文字本來就一定避開。
 *
 * 寫死的整數不分寫在主張或相關的操作的條件裡：「`last` 是 5 才做得到的 `mark`」和主張直接寫 5 一樣。
 */
function pinnedPicks(world: ExpressionWorld, claim: RuleClaim, found: Spread): ReadonlySet<string> {
	const picks = claim.claim.kind === 'invariant' || claim.claim.kind === 'absence' ? freshPicks(world, found) : []
	if (picks.length === 0) return new Set()
	const facts = factsOf(world, found, claim)
	const links = linkNames(world, facts, found.nouns.keys(), () => undefined)
	const { counted } = numericPlaces(world, facts, links)
	const rootOf = (noun: string) => {
		const key = links.touch(nounPlace(world, noun))
		return key === undefined ? undefined : links.root(key)
	}
	const still = [...found.nouns.keys()].filter(noun => ownerOf(world, noun).kind !== 'none' && (world.noun(noun)!.data[OUTSIDE_FIELD] === 'fixed' || !Object.hasOwn(world.noun(noun)!.data, INITIAL_FIELD)))
	const named = new Set([...claimSubjects(claim.claim), ...found.claim.subjects, ...still].filter(noun => world.noun(noun) !== undefined).map(rootOf))
	const numbers = new Set([...links.members()].filter(([, keys]) => keys.some(key => nameKind(world, links.known.get(key)!.type) === 'integer' && (links.textsAt(key).size > 0 || counted.has(key)))).map(([root]) => root))
	return new Set(picks.filter((noun) => {
		const root = rootOf(noun)
		return root !== undefined && (named.has(root) || numbers.has(root))
	}))
}

/**
 * 和用不完的 `fresh` 有關、存下來、還沒有放進來的名詞（17 §6 第 8 點〔共識：D587 (13)〕）→ 是哪一個 `fresh`。值被用掉會改變答案（{@link Relevant.sought}），而且有地方拿去比時才放；`invariant`、`absence` 是指定了某個值時（{@link pinnedPicks}）。
 * 只因為是 `reachability` 才要找的，走到之前不會一定要先占住某個值的文字不放（{@link freelyTaken}）。整數不避開規格裡寫死的數，起始值也可能就是要的那一個，照樣要放。
 */
function relatedOf(world: ExpressionWorld, claim: RuleClaim, found: Spread, pinned: ReadonlySet<string>): ReadonlyMap<string, string> {
	if (found.sought.size === 0 && pinned.size === 0) return new Map()
	const facts = factsOf(world, found, claim)
	const links = linkNames(world, facts, found.nouns.keys(), () => undefined)
	const places = relatedPlaces(world, claim)
	const more = new Map<string, string>()
	let compared: ReadonlySet<string> | undefined
	for (const noun of pinned) for (const place of places(noun)) if (!found.nouns.has(place.noun)) more.set(place.noun, noun)
	// 相關的操作改了、沒有寫改成什麼的清單，識別欄位可能剛好是要挑的那一個（§1.5），不分有沒有連成一組。`reachability` 不放，照 §5.3 列成限定（D585 (7)）。
	const lost = new Set(facts.parts.flatMap(({ outcomes }) => outcomes.flatMap(({ changes }) => [...changes].filter(([noun, effects]) => effects.length === 0 && !found.nouns.has(noun)).map(([noun]) => noun))))
	if (lost.size > 0) for (const noun of pinned) for (const place of identitiesOf(world, spentKind(world, world.noun(noun)?.type))) if (lost.has(place.noun)) more.set(place.noun, noun)
	for (const noun of freshPicks(world, found)) {
		const kind = spentKind(world, world.noun(noun)?.type)!
		if (!found.sought.has(kind)) continue
		const own = links.touch(nounPlace(world, noun))
		if (own === undefined) continue
		compared ??= new Set(comparedPlaces(world, facts, links.known.values(), place => isIdentity(world, place)).flatMap(place => links.has(placeKey(place)) ? links.root(placeKey(place)) : []))
		if (compared.has(links.root(own))) for (const place of places(noun)) if (!found.nouns.has(place.noun) && (found.spent.has(kind) || kind === 'integer' || !freelyTaken(world, place.noun))) more.set(place.noun, noun)
	}
	return more
}

/** 起始值有寫，之後也只會存進同一步用 `fresh` 挑的值：挑的時候換一個就好，不會占住要的那一個（D587 (13)）。看不出來的都當成會。 */
function freelyTaken(world: ExpressionWorld, noun: string): boolean {
	const data = world.noun(noun)?.data
	if (!data || !Object.hasOwn(data, INITIAL_FIELD) || data[OUTSIDE_FIELD] === 'free') return false
	return [...nounUses(world).changes.get(noun) ?? []].every(operation => operationParts(world, operation)?.outcomes.every(({ outcome, changes }) => {
		const effects = changes.get(noun)
		return effects === undefined || (effects.length > 0 && effects.every(({ entry }) => isRecord(entry) && entry.follow === undefined && (outcome.choices ?? []).some(choice => choice.fresh && choice.noun === entry.noun)))
	}) ?? false)
}

type Spread = Omit<Relevant, 'pinned'> & Readonly<{ /** 因為和 `fresh` 有關才放的名詞。 */ related: ReadonlyMap<string, string> }>

function spreadFrom(world: ExpressionWorld, claim: RuleClaim, related: ReadonlyMap<string, string>): Spread {
	const about = claimSubjectsOf(world, claim)
	const nouns = new Map<string, RelevantWhy>()
	const lifecycles = new Map<string, RelevantWhy>()
	const operations = new Map<string, RelevantWhy>()
	const subjects = new Map<string, RelevantWhy>()
	let grown: boolean
	const put = (into: Map<string, RelevantWhy>, id: string | undefined, point: RelevantPoint, from?: string) => {
		if (id === undefined || into.has(id)) return
		into.set(id, from === undefined ? { point } : { point, from })
		grown = true
	}
	const putReads = (reads: Reads, point: RelevantPoint, from?: string) => {
		for (const noun of reads.nouns) put(nouns, noun, point, from)
		for (const lifecycle of reads.lifecycles) put(lifecycles, lifecycle, point, from)
	}
	const uses = nounUses(world)
	const flows = flowsOf(world)

	const ofNoun = (id: string) => {
		for (const operation of uses.changes.get(id) ?? []) put(operations, operation, 1, id)
		const owner = ownerOf(world, id)
		if (owner.kind === 'subject') put(subjects, owner.subject, 2, id)
		if (owner.kind !== 'none') for (const { target } of refReferences(world.noun(id)?.type)) put(nouns, target, 6, id)
	}
	const ofLifecycle = (id: string) => {
		for (const triggers of lifecycleTriggers(world, id).values()) for (const { operation } of triggers) put(operations, operation, 1, id)
		put(subjects, lifecycleSubject(world, id), 2, id)
		for (const event of environmentEvents(world, id)) {
			putReads(event.reads, 7, id)
			for (const subject of environmentTouches(world, event).subjects) put(subjects, subject, 2, id)
		}
	}
	const ofOperation = (id: string, parts: OperationParts) => {
		for (const reads of guardReads(parts)) putReads(reads, 3, id)
		for (const list of parts.lists) put(nouns, list, 3, id)
		for (const subject of operationTouches(world, id).subjects) put(subjects, subject, 2, id)
		for (const part of parts.outcomes) {
			for (const event of part.outcome.events ?? []) put(lifecycles, event.lifecycleId, 3, id)
			for (const [noun, effects] of part.changes) {
				if (!alwaysFits(world, part, noun)) put(nouns, noun, 5, id)
				if (nouns.has(noun)) for (const effect of effects) putReads(effect.reads, 4, id)
				if (!removesItems(world, part.changes.get(noun)!.map(effect => effect.entry), noun)) continue
				const referring = referringTo(world, noun)
				for (const item of referring.length > 0 ? [noun, ...referring] : []) put(nouns, item, 6, id)
			}
			for (const { noun, fresh } of part.outcome.choices ?? []) if (fresh) ofFresh(noun, limited(part, noun))
		}
	}
	/**
	 * 把同一組的值用掉的都相關：`fresh` 的值用得完（算不出有幾個值的也照用得完的）時，和主張是 `recoverability`、或挑的值有 `choices` 的限制時（D585 (5)）。
	 * 用不完的，組裡別的名詞存著什麼也要避開（§1.1），在 {@link relatedOf} 另外放。
	 */
	const ofFresh = (noun: string, narrowed: boolean) => {
		const runsOut = mayRunOut(world, noun)
		if (!runsOut && !narrowed && claim.claim.kind !== 'recoverability') return
		for (const place of flows.groupOf(noun)) {
			const member = place.noun
			if (ownerOf(world, member).kind !== 'none' && (runsOut || isIdentity(world, place))) put(nouns, member, 8, noun)
			for (const operation of uses.choices.get(member) ?? []) if (operationParts(world, operation)?.outcomes.some(({ outcome }) => outcome.choices?.some(choice => choice.noun === member && choice.fresh))) put(operations, operation, 8, noun)
			// 指出主體的名詞：建立它的操作會把名字用掉。
			for (const operation of creatorsOf(world, member)) put(operations, operation, 8, noun)
		}
	}

	for (const [noun, fresh] of related) put(nouns, noun, 8, fresh)
	putReads(about.reads, 'claim')
	for (const operation of about.happens) put(operations, operation, 'claim')
	for (const subject of about.subjects) put(subjects, subject, 'claim')
	do {
		grown = false
		for (const id of [...nouns.keys()]) ofNoun(id)
		for (const id of [...lifecycles.keys()]) ofLifecycle(id)
		for (const id of [...subjects.keys()]) for (const operation of creatorsOf(world, id)) put(operations, operation, 2, id)
		for (const id of [...operations.keys()]) {
			const parts = operationParts(world, id)
			if (parts) ofOperation(id, parts)
		}
	} while (grown)

	const changed = [...operations.keys()].flatMap(id => operationParts(world, id)?.outcomes.flatMap(part => [...part.changes.keys()]) ?? [])
	return {
		related,
		claim: about,
		nouns,
		lifecycles,
		operations,
		environment: [...lifecycles.keys()].flatMap(id => environmentEvents(world, id)),
		subjects,
		unplaced: new Set(changed.filter(noun => !nouns.has(noun))),
		spent: spentIn(world, claim, [...operations.keys()]),
		sought: spentIn(world, claim, [...operations.keys()], ['recoverability', 'reachability']),
		ownerMissing: new Set([...[...nouns.keys()].filter(noun => ownerOf(world, noun).kind === 'unwritten'), ...about.unwritten]),
	}
}

/** 用不完、`fresh` 又挑得到的型別；兩個值寫得一樣就是同一個。 */
export type SpentKind = 'text' | 'integer'
export function spentKind(world: ExpressionWorld, type: unknown): SpentKind | undefined {
	const own = fieldValueType(type as StoredFieldType | undefined, world.lists)
	return own?.type === 'text' || own?.type === 'integer' ? own.type : undefined
}
/** 照字面是哪一種值，同一種的才會一樣：enum 和文字一種，能是整數的數字一種（D587 (1)）。其他的不會和 `fresh` 挑的文字、整數一樣，是 undefined。 */
export function wordKind(world: ExpressionWorld, type: unknown): SpentKind | undefined {
	const own = fieldValueType(type as StoredFieldType | undefined, world.lists)
	return own?.type === 'enum' || own?.type === 'text' ? 'text' : own?.type === 'integer' || own?.type === 'decimal' ? 'integer' : undefined
}

/**
 * 哪幾種值，被別人用掉就看得出來：
 *
 * - `recoverability`：問的是走過的每一個時刻，都還有路回去；要的可能就是某一個值，寫出來的、`for` 的、存著的都算（D585 (4)）。
 * - `fresh` 挑的值有 `choices` 的限制：符合的被用掉，就挑不到，不知道會變成什麼（§1.5）。
 *
 * 其他的只問有沒有一種走法，永遠挑得到一個新的，少一個可以挑的不會多出走法。
 */
function spentIn(world: ExpressionWorld, claim: RuleClaim, operations: readonly string[], kinds: readonly unknown[] = ['recoverability']): ReadonlySet<SpentKind> {
	return new Set(operations.flatMap(id => operationParts(world, id)?.outcomes ?? []).flatMap(part => (part.outcome.choices ?? []).flatMap(({ noun, fresh }) => fresh && (kinds.includes(claim.claim.kind) || limited(part, noun)) ? spentKind(world, world.noun(noun)?.type) ?? [] : [])))
}

/** 挑這個名詞的值有 `choices` 的限制：合適的可能只有幾個。 */
export const limited = ({ limits }: OutcomePart, noun: string): boolean => limits.some(limit => limit.reads.given.has(noun))

/**
 * 有沒有和主張無關的操作會用掉一個文字的編號，enum 也算（D587 (1)）：用 `fresh` 挑、放進清單的識別欄位、當成建立的主體的名字。相關的操作挑的和建立的都記著，只有不相關的操作，和放進沒有放值的清單的，看不到（17 §5.3〔共識：D585 (6)〕）。`only` 是只看相關的操作：和主張無關的可以都不做，`reachability` 不用看。
 */
export function textsSpentUnseen(world: ExpressionWorld, relevant: Relevant, only?: 'relevant'): boolean {
	const isText = (noun: string | undefined) => noun !== undefined && wordKind(world, world.noun(noun)?.type) === 'text'
	const keepsIdentity = (noun: string): boolean => {
		const type = world.noun(noun)?.type
		return type?.type === 'list' && type.identity !== undefined && wordKind(world, type.fields.find(field => field.id === type.identity)?.type) === 'text'
	}
	return world.resources.some(({ kind, id, deleted }) => kind === 'operation' && !deleted && operationParts(world, id)?.outcomes.some(({ outcome, changes }) => {
		const seen = relevant.operations.has(id)
		if (only === 'relevant' && !seen) return false
		return [...changes].some(([noun, effects]) => (!seen || !relevant.nouns.has(noun)) && keepsIdentity(noun) && (effects.length === 0 || effects.some(({ entry }) => writesIdentity(world, entry, noun))))
			|| (!seen && ((outcome.choices ?? []).some(({ noun, fresh }) => fresh && isText(noun)) || (outcome.creates !== undefined && isText(lifecycleSubject(world, outcome.creates)))))
	}))
}

/** 這個改法可能存進新的識別值：新增、改識別欄位、整份換掉。只移除或改別的欄位的不會。 */
function writesIdentity(world: ExpressionWorld, entry: unknown, noun: string): boolean {
	const type = world.noun(noun)?.type
	const change = listChange(entry)
	return !change || wholeFormula(entry) !== undefined || change.add.length > 0 || (type?.type === 'list' && type.identity !== undefined && Object.hasOwn(change.change?.set ?? {}, type.identity))
}

/** 這些改法會讓清單少一筆：移除、改識別欄位（舊的值不在了）、整份換掉，和沒有寫 `effect`、不知道變成什麼的。 */
function removesItems(world: ExpressionWorld, entries: readonly unknown[], noun: string): boolean {
	const type = world.noun(noun)?.type
	if (type?.type !== 'list') return false
	return entries.length === 0 || entries.some((entry) => {
		const change = listChange(entry)
		return !change || wholeFormula(entry) !== undefined || change.remove !== undefined || (type.identity !== undefined && Object.hasOwn(change.change?.set ?? {}, type.identity))
	})
}

const referring = new WeakMap<ExpressionWorld, Map<string, string[]>>()

/** 存著 `ref`、指到這份清單的名詞。 */
function referringTo(world: ExpressionWorld, list: string): readonly string[] {
	let known = referring.get(world)
	if (!known) {
		referring.set(world, known = new Map())
		for (const { id, type, deleted } of world.nouns()) {
			if (deleted || ownerOf(world, id).kind === 'none') continue
			for (const { target } of refReferences(type)) known.set(target, [...known.get(target) ?? [], id])
		}
	}
	return known.get(list) ?? []
}
