import { UNKNOWN_VALUE, type ExpressionUnknown } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import { compiledName } from '../decision-table-compile'
import { definitionGraph } from '../definition-graph'
import type { StateVariable } from '../expression-compile'
import type { ExpressionWorld } from '../expression-world'
import { mayLack, type StoredFieldType, type StoredNounType } from '../noun-type'
import { lifecycleReach, stateAt, type LifecycleReach } from '../operation-lifecycle'
import type { Reason } from './reasons'
import { isNow, type Reads } from './reads'
import { lifecycleSubject, ownerOf } from './subjects'

/**
 * 一次呼叫看得到的一個時刻：碰到的那幾個主體的（和整個系統的）存下來的名詞，和各份 Lifecycle 的快照（`lifecycleReach` 的第幾列）。
 *
 * 值是 `bedrock/expression` 的輸入的寫法，名稱用 ID 衍生的名稱（`expression-compile.ts` 的 `compiledInputs`）：沒有值是 null，不知道的地方是 `UNKNOWN_VALUE`。沒有列的當成不知道。
 */
export type Moment = Readonly<{
	nouns: ReadonlyMap<string, unknown>
	lifecycles: ReadonlyMap<string, number | ExpressionUnknown>
}>

/** 一個時刻，加上這次給的參數（和挑的值）：同一個名詞兩邊都有時，讀到的是這次給的。 */
export type View = Readonly<{ moment: Moment; given: ReadonlyMap<string, unknown> }>

/** 有一個地方不知道。 */
export function hasUnknown(value: unknown): boolean {
	if (value === UNKNOWN_VALUE) return true
	return Array.isArray(value) ? value.some(hasUnknown) : isRecord(value) && Object.values(value).some(hasUnknown)
}

/** `record` 有一部分不知道時整個不知道，清單是那一筆的那個欄位（17 §1.5 第二列）。 */
export function settled(type: StoredFieldType | StoredNounType, value: unknown): unknown {
	if (type.type !== 'list' || !Array.isArray(value)) return hasUnknown(value) ? UNKNOWN_VALUE : value
	return value.map((row: unknown) => isRecord(row) ? Object.fromEntries(Object.entries(row).map(([name, cell]) => [name, hasUnknown(cell) ? UNKNOWN_VALUE : cell])) : row)
}

/** 指出這種主體的參數或挑的值這次沒有值：這次呼叫沒有這種主體（17 §1.5）。 */
export const notGiven = ({ given }: Pick<View, 'given'>, subject: string | undefined): boolean => subject !== undefined && given.get(subject) === null

/** 指出這種主體的選填參數有沒有值不知道：這次呼叫可能沒有這種主體。 */
export const mayNotBeGiven = (world: ExpressionWorld, { given }: Pick<View, 'given'>, subject: string | undefined): boolean => subject !== undefined && given.get(subject) === UNKNOWN_VALUE && mayLack(world.noun(subject)?.type)

const subjectOf = (world: ExpressionWorld, noun: string): string | undefined => {
	const owner = ownerOf(world, noun)
	return owner.kind === 'subject' ? owner.subject : undefined
}

/** 讀一個名詞（不是由定義算出的）。 */
export function readNoun(world: ExpressionWorld, view: View, noun: string): unknown {
	if (view.given.has(noun) && !isNow(world, noun)) return view.given.get(noun)
	const subject = subjectOf(world, noun)
	if (notGiven(view, subject) || mayNotBeGiven(world, view, subject) || !view.moment.nouns.has(noun)) return UNKNOWN_VALUE
	return view.moment.nouns.get(noun)
}

export type CompleteReach = Extract<LifecycleReach, { status: 'complete' }>
/** 一份 Lifecycle 走得到的快照；模型不合法，或超過檢查的上限時是 undefined。 */
export function reachOf(world: ExpressionWorld, lifecycle: string): CompleteReach | undefined {
	const model = world.lifecycle(lifecycle)?.model
	const reach = model && lifecycleReach(model)
	return reach?.status === 'complete' ? reach : undefined
}

/** 一份 Lifecycle 的快照。 */
export function readSnapshot(world: ExpressionWorld, view: View, lifecycle: string): number | ExpressionUnknown {
	const subject = lifecycleSubject(world, lifecycle)
	return notGiven(view, subject) || mayNotBeGiven(world, view, subject) ? UNKNOWN_VALUE : view.moment.lifecycles.get(lifecycle) ?? UNKNOWN_VALUE
}

/** 一份 Lifecycle 的一個 member 的狀態（編譯後的名稱）。 */
export function readState(world: ExpressionWorld, view: View, { lifecycleId, member }: Pick<StateVariable, 'lifecycleId' | 'member'>): string | ExpressionUnknown {
	const row = readSnapshot(world, view, lifecycleId)
	const reach = reachOf(world, lifecycleId)
	const state = reach && typeof row === 'number' ? stateAt(reach, [row], member) : undefined
	return state === undefined ? UNKNOWN_VALUE : compiledName(state)
}

/** 這幾塊讀到的東西裡，不知道的是哪幾個；`at` 是在哪裡讀的。 */
export function unknownReads(world: ExpressionWorld, view: View, reads: Pick<Reads, 'nouns' | 'given' | 'lifecycles'>, at: Omit<Reason, 'code'>): readonly Reason[] {
	const graph = definitionGraph(world)
	const missing = new Set<string>()
	/** 有沒有給都不知道的主體。 */
	const unsure = new Set<string>()
	const read = [...new Set([...reads.nouns, ...reads.given])].filter((noun) => {
		if (graph.computed(noun) && !view.given.has(noun)) return false
		const subject = view.given.has(noun) ? undefined : subjectOf(world, noun)
		if (notGiven(view, subject)) {
			missing.add(subject!)
			return false
		}
		if (mayNotBeGiven(world, view, subject)) {
			unsure.add(subject!)
			return false
		}
		return hasUnknown(readNoun(world, view, noun))
	})
	const lifecycles = [...reads.lifecycles].filter((lifecycle) => {
		const subject = lifecycleSubject(world, lifecycle)
		if (!notGiven(view, subject) && !mayNotBeGiven(world, view, subject)) return readSnapshot(world, view, lifecycle) === UNKNOWN_VALUE
		;(notGiven(view, subject) ? missing : unsure).add(subject!)
		return false
	})
	const nouns = [...new Set([...read, ...unsure])]
	const others: readonly Reason[] = nouns.length + lifecycles.length > 0 || missing.size === 0
		? [{ code: 'value_unknown', ...at, ...(nouns.length > 0 ? { nouns: nouns.sort() } : {}), ...(lifecycles.length > 0 ? { lifecycles: lifecycles.sort() } : {}) }]
		: []
	return [...[...missing].sort().map((noun): Reason => ({ code: 'subject_not_given', ...at, noun })), ...others]
}
