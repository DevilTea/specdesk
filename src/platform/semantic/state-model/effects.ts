import { canonicalExpressionDecimal, compileUncertainExpressionEvaluation, compileUncertainExpressionFollowUp, UNKNOWN_VALUE } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import { isDecimalString } from '../decision-table'
import { compiledName } from '../decision-table-compile'
import { definedByOf } from '../defined-by'
import { pairHolds } from '../effect-values'
import { closureOf, compileDefinitions } from '../expression-compile'
import { effectReferences, walkPredicate, type ExpressionReference } from '../expression-format'
import type { ExpressionWorld } from '../expression-world'
import { listChange, mergedListEntry, wholeFormula } from '../list-map'
import { refReferences, type StoredFieldType, type StoredListType, type StoredNounType } from '../noun-type'
import { TRUE } from '../stored-conditions'
import type { Evaluator } from './evaluate'
import { alwaysFits, borrowedRefs } from './fits'
import { hasUnknown, settled, unknownReads, type View } from './moment'
import type { EffectPart, OutcomePart } from './parts'
import { mergeReads } from './reads'
import { distinctReasons, type Reason } from './reasons'
import { ownerOf } from './subjects'

/**
 * 一個結果的 `effect` 做完之後（17 §1.4 第 6 點、§1.5〔共識：D555、D570〕）：全部用操作之前的值算，一次寫入。
 *
 * - `values`：改到的每一個名詞的新值，不知道的地方是 `UNKNOWN_VALUE`；`why` 是那幾個為什麼不知道。
 * - `outside`：確定不合型別，不知道會變成什麼。
 * - `mayOutside`：可能不合型別：另外多一步「不知道會變成什麼」，兩步都只算可能。
 * - `doubts`：其他讓這一步不算確定的原因。
 */
export type Effects = Readonly<{
	values: ReadonlyMap<string, unknown>
	why: ReadonlyMap<string, readonly Reason[]>
	outside: readonly Reason[]
	mayOutside: readonly Reason[]
	doubts: readonly Reason[]
}>

/** 問其他主體存的值時，要扣掉的是這個時刻裡的那一個，說不出名字（17 §1.5〔共識：D573 (2)〕）。 */
export const IN_MOMENT = Symbol('the subject in the moment')
/** 除了 `subject` 以外的每一個主體存的這個名詞，沒有全部放進來時是 undefined（`step.ts` 的 `Call`）。 */
type Others = ((noun: string, subject: unknown) => readonly unknown[] | undefined) | undefined
export type CompiledEffects = (view: View, others?: Others) => Effects

type Place = Readonly<{ operation: string; outcome: string }>
const STEP = 'step'
const pairName = (index: number): string => `pair${index}`

/**
 * 編譯一個結果的 `effect` 一次，對很多個時刻套用。`nouns` 是要看的名詞，沒有給時是全部；其他的改了什麼都不算。編譯不過、或好幾個 `effect` 合不起來時（A、B 級的錯）是 undefined。
 */
export function compileEffects(world: ExpressionWorld, evaluator: Evaluator, operation: string, part: OutcomePart, nouns?: ReadonlySet<string>): CompiledEffects | undefined {
	const at: Place = { operation, outcome: part.outcome.id }
	const changes = part.outcome.changes.filter(noun => (nouns?.has(noun) ?? true) && definedByOf(world.noun(noun)?.data) === undefined)
	const written = changes.flatMap((noun) => {
		const type = world.noun(noun)?.type
		const effects = part.changes.get(noun) ?? []
		return type && effects.length > 0 ? [{ noun, type, effects, fits: alwaysFits(world, part, noun), reads: mergeReads(effects.map(effect => effect.reads)) }] : []
	})
	const unwritten = changes.filter(noun => (part.changes.get(noun) ?? []).length === 0)

	const set: Record<string, unknown> = {}
	const references: ExpressionReference[] = []
	/** 兩個 `effect` 改同一個名詞，算出來要相同。 */
	const pairs: { noun: string; holds: unknown }[] = []
	for (const { noun, type, effects } of written) {
		const entries = effects.map(effect => effect.entry)
		set[noun] = type.type === 'list' ? mergedListEntry(type, entries) : entries[0]
		if (set[noun] === undefined) return undefined
		for (const [index, left] of entries.entries()) for (const right of entries.slice(index + 1)) {
			const same = pairHolds(world, type, noun, left, right, entries)
			if (same && 'reason' in same) return undefined
			if (same) pairs.push({ noun, holds: same.holds })
		}
	}
	const compiled = written.length === 0 ? undefined : (() => {
		references.push(...effectReferences({ index: 0, path: '', outcome: part.outcome.id, set }))
		for (const { holds } of pairs) walkPredicate(holds, '', { definition: part.outcome.id, references })
		const closure = closureOf(world, [], references)
		if (closure.problems.length > 0) return undefined
		const { result } = compileDefinitions(world, closure, undefined, { properties: { [STEP]: { followUp: set, holds: TRUE } }, predicates: Object.fromEntries(pairs.map(({ holds }, index) => [pairName(index), holds])) })
		if (!result.valid) return undefined
		const same = pairs.length === 0 ? undefined : compileUncertainExpressionEvaluation(result.data, { formulas: [], predicates: pairs.map((_, index) => pairName(index)), remember: true })
		return { closure, next: compileUncertainExpressionFollowUp(result.data, STEP, { remember: true }), same }
	})()
	if (written.length > 0 && !compiled) return undefined
	const integrity = integrityOf(world, written, new Set(unwritten), nouns)

	return (view, others) => {
		const values = new Map<string, unknown>(unwritten.map(noun => [noun, UNKNOWN_VALUE]))
		const why = new Map<string, readonly Reason[]>(unwritten.map(noun => [noun, [{ code: 'effect_missing', ...at, noun }]]))
		const outside: Reason[] = []
		const mayOutside: Reason[] = []
		const doubts: Reason[] = []
		const mayNotFit = (noun: string, reasons: readonly Reason[] = []) => void mayOutside.push({ code: 'value_out_of_type', ...at, noun }, ...reasons)
		if (compiled) {
			const inputs = evaluator.inputs(compiled.closure, view)
			const result = compiled.next(inputs)
			const same = compiled.same?.(inputs)
			for (const { noun, type, effects, fits, reads } of written) {
				const next = result.success ? result.nouns[compiledName(noun)] : undefined
				// 逐筆改的是存下來的那一份，輸入只放得下參數的那一份：當成不知道，好幾個 `effect` 也比不出來。
				const hidden = view.given.has(noun) && effects.some(effect => listChange(effect.entry) !== undefined)
				const agreed = pairs.flatMap((pair, index) => {
					const item = pair.noun === noun ? same?.success && !hidden ? same.predicates[pairName(index)] : { status: 'unknown' as const } : undefined
					return item ? [item.status === 'value' ? item.value : 'unknown'] : []
				})
				const unread = () => unknownReads(world, view, reads, { ...at, noun })
				if (agreed.some(item => item !== true)) {
					const reasons: readonly Reason[] = [{ code: 'effect_conflict', ...at, noun, effects: [...new Set(effects.map(effect => effect.rule))].sort() }, ...agreed.includes('unknown') ? unread() : []]
					values.set(noun, UNKNOWN_VALUE)
					why.set(noun, reasons)
					doubts.push(...reasons)
					if (!fits) mayNotFit(noun)
					continue
				}
				if (next?.status === 'outside' && !hidden) {
					outside.push({ code: 'value_out_of_type', ...at, noun })
					values.set(noun, UNKNOWN_VALUE)
					continue
				}
				const value = next?.status === 'value' && !hidden ? settled(type, next.value) : UNKNOWN_VALUE
				values.set(noun, value)
				if (!hasUnknown(value)) continue
				const reasons = unread()
				why.set(noun, reasons)
				if (!fits && computedUnknown(type, effects, value)) mayNotFit(noun, reasons)
			}
		}
		const found = integrity(view, values, others)
		for (const noun of found.broken) outside.push({ code: 'value_out_of_type', ...at, noun })
		// 清單沒有寫 `effect` 才看不出來的，原因也列。
		for (const [noun, lists] of found.unsure) mayNotFit(noun, [...lists].filter(list => unwritten.includes(list)).map(list => ({ code: 'effect_missing', ...at, noun: list })))
		return { values, why, outside: distinctReasons(outside), mayOutside: distinctReasons(mayOutside), doubts: distinctReasons(doubts) }
	}
}

/** 不知道的地方是這次算出來的，不是原本就有、沒有改到的。 */
function computedUnknown(type: StoredNounType, effects: readonly EffectPart[], value: unknown): boolean {
	if (type.type !== 'list' || !Array.isArray(value)) return true
	const changes = effects.map(effect => listChange(effect.entry))
	if (changes.includes(undefined)) return true
	const set = new Set(changes.flatMap(change => Object.keys(change!.change?.set ?? {})))
	const names = type.fields.filter(field => set.has(field.id) || Object.keys(field.type.onlyIf ?? {}).some(governor => set.has(governor))).map(field => compiledName(field.id))
	const added = changes.reduce((total, change) => total + change!.add.length, 0)
	return value.some((row: unknown, index) => isRecord(row) && (index >= value.length - added ? hasUnknown(row) : names.some(name => row[name] === UNKNOWN_VALUE)))
}

// ---- 做完之後才看得出來的：識別值重複，和存下來的 `ref` 指不到 ----

type WrittenNoun = Readonly<{ noun: string; type: StoredNounType; effects: readonly EffectPart[]; fits: boolean }>
/** `unsure` 是看不出來的，和指到哪幾份清單的 `ref` 看不出來。 */
type Broken = Readonly<{ broken: ReadonlySet<string>; unsure: ReadonlyMap<string, ReadonlySet<string>> }>

/**
 * 只看這一步改到的，和指到改過的清單的。沒寫 `effect` 的是型別裡的任何一個值，自己一定合型別（17 §1.5），不看；但是清單沒寫 `effect` 時，別的名詞指到的那一筆可能不在了（D573 (1)）。
 * `ref` 屬於某一種主體時，這次沒有改到的那幾個也要看（D573 (2)）。
 */
function integrityOf(world: ExpressionWorld, written: readonly WrittenNoun[], unwritten: ReadonlySet<string>, nouns?: ReadonlySet<string>): (view: View, values: ReadonlyMap<string, unknown>, others: Others) => Broken {
	const changed = new Map(written.map(item => [item.noun, item]))
	/** 原本在的那一筆，做完之後可能不在了。 */
	const shrinks = new Set([...[...unwritten].filter(noun => world.noun(noun)?.type?.type === 'list'), ...written.flatMap(({ noun, type, effects }) => type.type === 'list' && effects.some(({ entry }) => {
		const change = listChange(entry)
		return !change || wholeFormula(entry) !== undefined || change.remove !== undefined || (type.identity !== undefined && Object.hasOwn(change.change?.set ?? {}, type.identity))
	}) ? [noun] : [])])
	const referring = world.nouns().flatMap(({ id, type, deleted }) => {
		const owner = ownerOf(world, id)
		if (deleted || !type || !(nouns?.has(id) ?? true) || owner.kind === 'none') return []
		const subject = owner.kind === 'subject' ? owner.subject : undefined
		const borrowed = borrowedRefs(world, id, changed.get(id)?.effects ?? [])
		return [...new Set(refReferences(type).map(reference => reference.target))].filter(target => changed.has(id) || changed.has(target) || shrinks.has(target)).map(target => ({ id, type, target, subject, borrowed: borrowed.has(target) }))
	})
	return (view, values, others) => {
		const { moment } = view
		const after = (noun: string): unknown => values.has(noun) ? values.get(noun) : moment.nouns.has(noun) ? moment.nouns.get(noun) : UNKNOWN_VALUE
		const broken = new Set<string>()
		const unsure = new Map<string, Set<string>>()
		const unclear = (noun: string, list?: string) => {
			const lists = unsure.get(noun) ?? new Set<string>()
			unsure.set(noun, list === undefined ? lists : lists.add(list))
		}
		for (const { noun, type, fits } of written) {
			if (type.type !== 'list' || type.identity === undefined) continue
			const { known, open } = identities(type, after(noun)) ?? { known: [], open: false }
			if (new Set(known).size < known.length) broken.add(noun)
			else if (open && !fits) unclear(noun)
		}
		for (const { id, type, target, subject, borrowed } of referring) {
			const list = world.noun(target)?.type
			const items = list?.type === 'list' ? identities(list, after(target)) : undefined
			// 清單自己也屬於某一種主體時，別的主體（或整個系統）的 `ref` 指的不一定是這一份：找不到也不能說一定指不到。
			const owner = ownerOf(world, target)
			const check = (value: unknown, sameList: boolean) => {
				for (const ref of refsTo(type, target, value)) {
					if (ref !== UNKNOWN_VALUE && items) {
						if (items.known.includes(canonical(ref))) continue
						if (items.open || !sameList || borrowed) unclear(id, target)
						else broken.add(id)
					}
					// 不知道是哪一筆，或不知道對方有哪幾筆：原本在的不見了才會指不到；這次才存進來的另外看一不一定合型別。
					else if (shrinks.has(target) || borrowed || (!items && changed.get(id)?.fits === false)) unclear(id, target)
				}
			}
			// 做完之後的值，和 `moment` 裡沒有改到的那一份：不管這次有沒有碰到、有沒有指出是哪一個，存著就要看。
			if (!unwritten.has(id) && (subject === undefined || values.has(id) || moment.nouns.has(id))) check(after(id), owner.kind !== 'subject' || owner.subject === subject)
			if (subject === undefined || !shrinks.has(target)) continue
			// 沒有改到這個名詞時，每一個都還是原本的，全部都看。改到了就要扣掉改的那一個；不知道是哪一個時，問不出其他的是誰。
			// `per` 沒有寫名詞、或這次沒有給那個名詞時，改到的就是 `moment` 裡的那一個。
			const own = !values.has(id) ? null : view.given.has(subject) ? view.given.get(subject) ?? UNKNOWN_VALUE : IN_MOMENT
			const rest = own === UNKNOWN_VALUE ? undefined : others?.(id, own)
			if (!rest) unclear(id, target)
			else for (const value of rest) check(value, owner.kind !== 'subject')
		}
		for (const noun of broken) unsure.delete(noun)
		return { broken, unsure }
	}
}

export const canonical = (value: unknown): unknown => isDecimalString(value) ? canonicalExpressionDecimal(value) : value

/** 一份清單每一筆的識別值；`open` 是有不知道的。整份不知道時是 undefined。 */
export function identities(type: StoredListType, value: unknown): Readonly<{ known: readonly unknown[]; open: boolean }> | undefined {
	if (!Array.isArray(value) || type.identity === undefined) return undefined
	const name = compiledName(type.identity)
	const all = value.map((row: unknown) => isRecord(row) ? row[name] : UNKNOWN_VALUE)
	return { known: all.filter(item => item !== UNKNOWN_VALUE).map(canonical), open: all.includes(UNKNOWN_VALUE) }
}

/** 一個值裡面指到這份清單的每一個 `ref`；沒有值的不算。 */
export function refsTo(type: StoredNounType | StoredFieldType, target: string, value: unknown): readonly unknown[] {
	if (value === null || value === undefined || !refReferences(type).some(reference => reference.target === target)) return []
	if (value === UNKNOWN_VALUE || type.type === 'ref') return [value]
	if (type.type === 'set') return Array.isArray(value) ? value : []
	const rows = type.type === 'list' ? value as readonly unknown[] : [value]
	return type.type === 'list' || type.type === 'record' ? rows.flatMap(row => isRecord(row) ? type.fields.flatMap(field => refsTo(field.type, target, row[compiledName(field.id)])) : [UNKNOWN_VALUE]) : []
}
