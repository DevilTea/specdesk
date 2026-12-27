import { isRecord } from '../../../domain/validation'
import { claimConditions, claimReferences, claimSubjects, mapHappens, type RuleClaim } from '../claim-format'
import { definedByOf } from '../defined-by'
import { worldOutputs, type ExpressionWorld } from '../expression-world'
import { listChange, MAPPED_ITEM } from '../list-map'
import { OUTSIDE_FIELD, PER_FIELD, PER_SYSTEM } from '../noun-state'
import { finalSubject } from '../noun-state-check'
import { refReferences } from '../noun-type'
import { valueSupply } from '../operation-choices'
import { nounUses } from '../operation-returns'
import { effectReads, guardReads, operationParts, type EnvironmentEvent, type OperationParts, type OutcomePart } from './parts'
import { readsOf, tableColumns, type Reads } from './reads'
import { itemOf, leaves, nounPlace, origins, placeField, visit, type Item, type Place } from './terms'

/**
 * 主體：資料屬於誰、操作碰到哪幾種、是不是知道是哪一對（17 §1.1、§1.3、§2〔共識：D554、D560〕）。
 *
 * 一種主體的名字是 `per` 一路指到最後的那一個 ID（{@link finalSubject}）：沒有寫 `per` 的 Lifecycle，或指出主體的名詞。同一個名字就是同一種。
 */

/**
 * 一個名詞的資料屬於誰：
 *
 * - `subject`：某一種主體，每一個各一份。`system`：整個系統一份。
 * - `unwritten`：有操作會改，沒有寫屬於誰（`per` 指不到的也是）。
 * - `shared`：沒有操作會改、也沒有寫 `per` 的（設定、`outside`），不屬於任何主體。
 * - `none`：沒有自己存下來的值：由定義算出的，或只當參數、挑的值、`for` 的。
 */
export type Owner = Readonly<{ kind: 'subject'; subject: string }> | Readonly<{ kind: 'system' | 'unwritten' | 'shared' | 'none' }>

export function ownerOf(world: ExpressionWorld, id: string): Owner {
	const noun = world.noun(id)
	if (!noun || definedByOf(noun.data) !== undefined) return { kind: 'none' }
	const changed = nounUses(world).changes.has(id)
	if (Object.hasOwn(noun.data, PER_FIELD) && (changed || Object.hasOwn(noun.data, OUTSIDE_FIELD))) {
		const subject = finalSubject(world, noun.data.per)
		return subject === undefined ? { kind: 'unwritten' } : subject === PER_SYSTEM ? { kind: 'system' } : { kind: 'subject', subject }
	}
	if (changed) return { kind: 'unwritten' }
	return { kind: Object.hasOwn(noun.data, OUTSIDE_FIELD) || Object.hasOwn(noun.data, 'initial') ? 'shared' : 'none' }
}

/** 一份 Lifecycle 說的是哪一種主體；整個系統一份的、或指不到的是 undefined。 */
export function lifecycleSubject(world: ExpressionWorld, lifecycle: string): string | undefined {
	const subject = finalSubject(world, { lifecycleId: lifecycle })
	return subject === PER_SYSTEM ? undefined : subject
}

/**
 * 從一份 `per` 一路走到最後的主體，經過的每一份 Lifecycle 和最後的名詞（ID）。走法和 {@link finalSubject} 相同；指不到或繞圈時停在那裡。
 */
export function ownersAlong(world: ExpressionWorld, per: unknown): readonly string[] {
	const found: string[] = []
	let at = per
	while (isRecord(at)) {
		const id = at.lifecycleId ?? at.nounId
		if (typeof id !== 'string' || found.includes(id)) break
		found.push(id)
		at = at.lifecycleId === undefined ? undefined : world.lifecycle(id)?.model?.doc.per
	}
	return found
}

/** 這些讀到的資料屬於哪幾種主體，和沒有寫屬於誰的名詞。 */
export function subjectsOf(world: ExpressionWorld, { nouns, lifecycles }: Pick<Reads, 'nouns' | 'lifecycles'>): Readonly<{ subjects: ReadonlySet<string>; unwritten: ReadonlySet<string> }> {
	const subjects = new Set<string>()
	const unwritten = new Set<string>()
	for (const noun of nouns) {
		const owner = ownerOf(world, noun)
		if (owner.kind === 'subject') subjects.add(owner.subject)
		else if (owner.kind === 'unwritten') unwritten.add(noun)
	}
	for (const lifecycle of lifecycles) {
		const subject = lifecycleSubject(world, lifecycle)
		if (subject !== undefined) subjects.add(subject)
	}
	return { subjects, unwritten }
}

/** 不知道碰到的是哪一個、哪一對主體的原因（17 §1.3）。都讓這一步只算可能做得到。 */
export type Unclear =
	/** 碰到兩種以上，不是每一種都有參數或挑的值指出來。 */
	| Readonly<{ why: 'pair'; subjects: readonly string[] }>
	/** 碰到一種主體，又用參數（或挑的值）去找整個系統一份的清單，不知道怎麼對應（D572）。 */
	| Readonly<{ why: 'lookup'; subject: string; lists: readonly string[] }>
	/** 讀到或改到沒有寫屬於誰的名詞，不知道有沒有碰到別種主體。 */
	| Readonly<{ why: 'unwritten'; nouns: readonly string[] }>

export type Touches = Readonly<{
	/** 碰到的每一種主體，包括會建立的。看的是整個操作，和主張有沒有關係都一樣。 */
	subjects: ReadonlySet<string>
	/** 會建立的那幾種 → 建立它的結果。 */
	created: ReadonlyMap<string, ReadonlySet<string>>
	/** 建立一種主體，又在別的結果改到同一種的那幾種（17 §5.4）：不往下查。 */
	createdAndChanged: ReadonlySet<string>
	/** 讀到或改到的名詞裡，有操作會改、沒有寫屬於誰的。 */
	unwritten: ReadonlySet<string>
	/** 每一個結果（ID）：不知道是哪一個、哪一對的原因；空的是知道。 */
	unclear: ReadonlyMap<string, readonly Unclear[]>
}>

const cache = new WeakMap<ExpressionWorld, Map<string, Touches>>()
const NO_TOUCH: Touches = { subjects: new Set(), created: new Map(), createdAndChanged: new Set(), unwritten: new Set(), unclear: new Map() }

/** 一個操作碰到哪幾種主體（17 §1.3 第 1 種）。 */
export function operationTouches(world: ExpressionWorld, operation: string): Touches {
	let known = cache.get(world)
	if (!known) cache.set(world, known = new Map())
	let found = known.get(operation)
	if (!found) {
		const parts = operationParts(world, operation)
		known.set(operation, found = parts ? touchesOf(world, parts) : NO_TOUCH)
	}
	return found
}

function touchesOf(world: ExpressionWorld, parts: OperationParts): Touches {
	const { outcomes } = parts
	const read = [...guardReads(parts), ...effectReads(parts), readsOf(world, [...parts.lists].map(noun => ({ noun })))].map(reads => subjectsOf(world, reads))
	const changed = new Map(outcomes.map(({ outcome, changes }) => [outcome.id, subjectsOf(world, { nouns: new Set(changes.keys()), lifecycles: new Set((outcome.events ?? []).map(event => event.lifecycleId)) })]))
	const created = new Map<string, Set<string>>()
	for (const { outcome } of outcomes) {
		const subject = outcome.creates === undefined ? undefined : lifecycleSubject(world, outcome.creates)
		if (subject !== undefined) created.set(subject, new Set([...created.get(subject) ?? [], outcome.id]))
	}
	const all = [...read, ...changed.values()]
	const subjects = new Set([...all.flatMap(item => [...item.subjects]), ...created.keys()])
	const unwritten = new Set(all.flatMap(item => [...item.unwritten]))
	const createdAndChanged = new Set([...created].filter(([subject, by]) => [...changed].some(([outcome, item]) => !by.has(outcome) && item.subjects.has(subject))).map(([subject]) => subject))

	// 會建立的那一種，這次碰到的是新的那一個（沒有建立成功的那一次一個都沒有碰到），不用和別的配對。
	const existing = [...subjects].filter(subject => !created.has(subject))
	const lists = existing.length === 0 ? undefined : systemLookups(world, parts)
	const unclear = new Map(outcomes.map(({ outcome, given }) => [outcome.id, unclearOf(existing, unwritten, given, lists?.(outcome.id) ?? [])]))
	return { subjects, created, createdAndChanged, unwritten, unclear }
}

function unclearOf(existing: readonly string[], unwritten: ReadonlySet<string>, given: ReadonlySet<string>, lists: readonly string[]): readonly Unclear[] {
	const unnamed = existing.filter(subject => !given.has(subject))
	return [
		...(unwritten.size > 0 ? [{ why: 'unwritten' as const, nouns: [...unwritten].sort() }] : []),
		...(existing.length > 1 && unnamed.length > 0 ? [{ why: 'pair' as const, subjects: [...existing].sort() }] : []),
		// 這次沒有指出是哪一個（寫了名詞、但不是這個操作的參數的也是，D572 (2)），而參數指到了清單的某一筆：那一筆和這個主體怎麼對應，看不出來。
		...(lists.length > 0 ? unnamed.map(subject => ({ why: 'lookup' as const, subject, lists })) : []),
	]
}

/** 一個環境事件碰到哪幾種主體（17 §1.3 第 2 種）：它自己的，和條件讀到的。沒有參數可以指出是哪一對。 */
export function environmentTouches(world: ExpressionWorld, event: EnvironmentEvent): Readonly<{ subjects: ReadonlySet<string>; unwritten: ReadonlySet<string>; unclear: readonly Unclear[] }> {
	const { nouns, lifecycles } = event.reads
	const { subjects, unwritten } = subjectsOf(world, { nouns, lifecycles: new Set([...lifecycles, event.lifecycle]) })
	return { subjects, unwritten, unclear: unclearOf([...subjects], unwritten, new Set(), []) }
}

/** 比較兩個值、或看一個值在不在另一個裡面的運算。 */
const COMPARISONS: ReadonlySet<unknown> = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'subset', 'intersect', 'difference'])

/**
 * 每一個結果用參數（或它挑的值）去找其中一筆的清單，只列整個系統一份的（17 §1.3〔共識：D572 (3)(4)〕）：`ref` 型別的參數指的，或一個比較的一邊讀到參數、另一邊讀到清單的識別欄位或 `ref` 欄位。
 *
 * - 看兩邊各讀到什麼，不看寫法：經過 `foldCase`、`if`、公式、決策表的輸出、`record` 或參數裡的欄位都算。`neq`、大小也算：反過來就是相等，看不出來時寧可說不知道。
 * - 只有 `permission` 讀到的參數不算，那是做的人。用不完的 `fresh` 也不算：它和用過的值都不同，找不到已經有的那一筆。用得完的只避開同一組的（{@link mayRunOut}），照樣算。
 */
function systemLookups(world: ExpressionWorld, parts: OperationParts): (outcome: string) => readonly string[] {
	const permissions = parts.conditions.filter(part => part.kind === 'permission').map(part => part.reads)
	const checks = parts.conditions.filter(part => part.kind === 'condition').map(part => part.reads)
	const own = parts.outcomes.map(part => ({ part, reads: [...part.limits.map(limit => limit.reads), ...[...part.changes.values()].flat().map(effect => effect.reads)] }))
	const isRead = (by: readonly Reads[], noun: string) => by.some(reads => reads.given.has(noun))
	const others = [...checks, ...own.flatMap(item => item.reads)]
	const params = new Set([...parts.params].filter(param => !isRead(permissions, param) || isRead(others, param)))
	const wholeSystem = (list: string): boolean => {
		const { kind } = ownerOf(world, list)
		return kind === 'system' || kind === 'shared' || (kind === 'none' && definedByOf(world.noun(list)?.data) === undefined)
	}
	/** 這幾個名詞是這次給的時，這些地方找的清單。 */
	const lookups = (given: ReadonlySet<string>, reads: readonly Reads[], outcomes: readonly OutcomePart[]): readonly string[] => {
		const found = new Set([...given].flatMap(noun => refReferences(world.noun(noun)?.type).map(reference => reference.target)))
		const look = (value: unknown, items?: Item) => visit(world, value, items, (node, scope) => {
			if (!COMPARISONS.has(node.op) || !Array.isArray(node.args)) return
			const sides = node.args.map(side => sideOf(world, side, scope, given))
			sides.forEach((side, index) => {
				if (sides.some((other, at) => at !== index && other.given)) for (const list of side.lists) found.add(list)
			})
		})
		for (const id of new Set(reads.flatMap(item => [...item.definitions]))) look(bodyOf(world, id))
		for (const { changes } of outcomes) for (const [noun, effects] of changes) for (const { entry } of effects) {
			const change = listChange(entry)
			if (change) look([change.remove, change.change?.where, change.change?.set], itemOf(world, noun, MAPPED_ITEM))
			look(change ? change.add : entry)
		}
		return [...found].filter(list => !given.has(list) && wholeSystem(list))
	}
	const shared = lookups(params, others, parts.outcomes)
	const byOutcome = new Map(own.map(({ part, reads }) => {
		const picked = new Set((part.outcome.choices ?? []).filter(choice => !choice.fresh || mayRunOut(world, choice.noun)).map(choice => choice.noun))
		return [part.outcome.id, picked.size === 0 ? shared : [...shared, ...lookups(picked, reads, [part])]]
	}))
	return outcome => [...new Set(byOutcome.get(outcome) ?? shared)].sort()
}

/** `fresh` 挑這個名詞時，值用不用得完（17 §1.1）；算不出有幾個值的，照用得完的。 */
export function mayRunOut(world: ExpressionWorld, noun: string): boolean {
	const supply = valueSupply(world.noun(noun)?.type, world.lists)
	return supply === 'runsOut' || supply === 'unknown'
}

export function bodyOf(world: ExpressionWorld, definition: string): unknown {
	const element = world.definition(definition)?.element
	return element?.formula?.expression ?? element?.predicate?.predicate
}

/** 比較的一邊讀到的，不管中間經過什麼：有沒有讀到這次給的，和讀到哪幾份清單的識別欄位或指到它的 `ref`。 */
function sideOf(world: ExpressionWorld, side: unknown, items: Item | undefined, given: ReadonlySet<string>): Readonly<{ given: boolean; lists: ReadonlySet<string> }> {
	const lists = new Set<string>()
	const seen = new Set<unknown>()
	let taken = false
	const read = (place: Place) => {
		if (given.has(place.noun)) {
			taken = true
			return
		}
		// 讀整筆、整份的，也讀到裡面的識別欄位和 `ref`。
		for (const steps of leaves(place.type)) {
			const at = steps.reduce<Place | undefined>((known, step) => known && placeField(world, known, step), place)
			if (!at) continue
			for (const { target } of refReferences(at.type)) lists.add(target)
			const list = world.noun(at.noun)?.type
			if (list?.type === 'list' && at.fields.length === 1 && at.fields[0] === list.identity) lists.add(at.noun)
		}
	}
	/** 同一段看過就不再看：引用繞圈（B 級）時也停得下來。 */
	const look = (value: unknown, scope?: Item): void => {
		if (Array.isArray(value)) value.forEach(item => look(item, scope))
		if (!isRecord(value) || seen.has(value)) return
		seen.add(value)
		visit(world, value, scope, (node, inner) => {
			// 這次給的蓋過存下來的，由定義算出的也一樣。
			if (typeof node.noun === 'string' && given.has(node.noun)) taken = true
			else if (typeof node.noun === 'string' || typeof node.field === 'string' || typeof node.formula === 'string') for (const place of origins(world, node, inner, [], [], look)) read(place)
			else if (typeof node.predicate === 'string') look(bodyOf(world, node.predicate))
			else if (typeof node.output === 'string') {
				// 輸出是照輸入選的：每一個輸入讀到的都算。
				const table = worldOutputs(world).get(node.output)?.table
				for (const { source } of table ? tableColumns(table) : []) look(source)
			}
			// 這次給的清單有幾筆、有沒有，也是讀到這次給的。
			else if (typeof node.list === 'string' && given.has(node.list)) taken = true
			// 從一份清單取整筆的，沒有寫是哪個欄位。
			else if (typeof node.list === 'string' && node.op === 'collect' && node.of === undefined) read(nounPlace(world, node.list))
		})
	}
	look(side, items)
	return { given: taken, lists }
}

/** 主張說的是哪幾種主體（17 §2）。 */
export type ClaimSubjects = Readonly<{
	/** 每一種各問一次的主體。 */
	subjects: ReadonlySet<string>
	/** 其中 `for` 指出是哪一個的。 */
	named: ReadonlySet<string>
	/** 主張的 `happens` 說的操作。 */
	happens: ReadonlySet<string>
	/** 主張讀到的。`for` 的名詞只在主張裡有值，記在 `given`。 */
	reads: Reads
	/** `happens` 的操作看不出碰到誰，讓主張說的是誰也看不出來的那幾個名詞（17 §1.1「什麼時候要寫」）。 */
	unwritten: ReadonlySet<string>
}>

/**
 * 讀到哪種主體的資料或狀態，就是說那一種；讀到的都是整個系統的，看 `happens` 的操作碰到哪幾種（17 §2）。`for` 列了指出主體的名詞時，不管有沒有讀，都是說那一個。
 */
export function claimSubjectsOf(world: ExpressionWorld, claim: RuleClaim): ClaimSubjects {
	const listed = new Set(claimSubjects(claim.claim))
	const reads = readsOf(world, [{ references: claimReferences(claim) }], listed)
	const happens = new Set<string>()
	for (const field of claimConditions(claim.claim)) mapHappens(claim.claim[field], '', (node) => {
		if (isRecord(node.happens) && typeof node.happens.operationId === 'string') happens.add(node.happens.operationId)
		return node
	})
	const known = subjectsOf(world, reads).subjects
	const named = new Set([...listed].filter(noun => identifies(world, noun)))
	const touches = [...happens].map(operation => operationTouches(world, operation))
	const subjects = new Set([...known.size > 0 ? known : touches.flatMap(item => [...item.subjects]), ...named])
	// 說的是某一種，而操作看得出來的部分沒有碰到它；或誰都沒有說，操作也完全看不出碰到誰。
	const hidden = touches.filter(item => subjects.size === 0 ? item.subjects.size === 0 : [...subjects].some(subject => !item.subjects.has(subject)))
	return { subjects, named, happens, reads, unwritten: new Set(hidden.flatMap(item => [...item.unwritten])) }
}

const identifying = new WeakMap<ExpressionWorld, ReadonlySet<string>>()

/** 有沒有資料或 Lifecycle 用這個名詞指出主體。 */
export function identifies(world: ExpressionWorld, noun: string): boolean {
	let known = identifying.get(world)
	if (!known) identifying.set(world, known = new Set([
		...world.nouns().flatMap((item) => {
			const owner = item.deleted ? undefined : ownerOf(world, item.id)
			return owner?.kind === 'subject' ? [owner.subject] : []
		}),
		...world.resources.flatMap(({ kind, id, deleted }) => (kind === 'lifecycle' && !deleted ? lifecycleSubject(world, id) : undefined) ?? []),
	]))
	return known.has(noun)
}

const creators = new WeakMap<ExpressionWorld, ReadonlyMap<string, readonly string[]>>()

/** 會建立這種主體的操作（沒有刪除的）；沒有的一開始就在（17 §1.2）。 */
export function creatorsOf(world: ExpressionWorld, subject: string): readonly string[] {
	let known = creators.get(world)
	if (!known) {
		const built = new Map<string, string[]>()
		for (const operation of world.operations()) {
			if (operation.deleted) continue
			for (const created of new Set(operation.outcomes.flatMap(({ creates }) => (creates === undefined ? undefined : lifecycleSubject(world, creates)) ?? []))) built.set(created, [...built.get(created) ?? [], operation.id])
		}
		creators.set(world, known = built)
	}
	return known.get(subject) ?? []
}
