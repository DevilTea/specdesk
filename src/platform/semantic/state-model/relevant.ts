import type { RuleClaim } from '../claim-format'
import type { ExpressionWorld } from '../expression-world'
import { listChange, wholeFormula } from '../list-map'
import { refReferences } from '../noun-type'
import { alwaysFits } from './fits'
import { flowsOf } from './flows'
import { environmentEvents, guardReads, operationParts, type EnvironmentEvent, type OperationParts } from './parts'
import { valueSupply } from '../operation-choices'
import { nounUses } from '../operation-returns'
import { lifecycleTriggers } from '../operation-lifecycle'
import type { Reads } from './reads'
import { claimSubjectsOf, creatorsOf, environmentTouches, lifecycleSubject, operationTouches, ownerOf, type ClaimSubjects } from './subjects'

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
	/** 該寫 `per` 而沒有寫的名詞（§1.1「什麼時候要寫」）：主張牽連到的，和 `happens` 的操作看不出碰到誰時它碰到的。有任何一個就不往下查。 */
	ownerMissing: ReadonlySet<string>
}>

export function relevantTo(world: ExpressionWorld, claim: RuleClaim): Relevant {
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
			for (const { noun, fresh } of part.outcome.choices ?? []) if (fresh) ofFresh(noun)
		}
	}
	/** 用得完的 `fresh`：把同一組的值用掉的都相關。算不出有幾個值的照用得完的放。 */
	const ofFresh = (noun: string) => {
		const supply = valueSupply(world.noun(noun)?.type, world.lists)
		if (supply !== 'runsOut' && supply !== 'unknown') return
		for (const { noun: member } of flows.groupOf(noun)) {
			if (ownerOf(world, member).kind !== 'none') put(nouns, member, 8, noun)
			for (const operation of uses.choices.get(member) ?? []) if (operationParts(world, operation)?.outcomes.some(({ outcome }) => outcome.choices?.some(choice => choice.noun === member && choice.fresh))) put(operations, operation, 8, noun)
			// 指出主體的名詞：建立它的操作會把名字用掉。
			for (const operation of creatorsOf(world, member)) put(operations, operation, 8, noun)
		}
	}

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
		claim: about,
		nouns,
		lifecycles,
		operations,
		environment: [...lifecycles.keys()].flatMap(id => environmentEvents(world, id)),
		subjects,
		unplaced: new Set(changed.filter(noun => !nouns.has(noun))),
		ownerMissing: new Set([...[...nouns.keys()].filter(noun => ownerOf(world, noun).kind === 'unwritten'), ...about.unwritten]),
	}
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
