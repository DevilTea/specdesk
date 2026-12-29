import { UNKNOWN_VALUE } from 'bedrock/expression'

import type { SemanticOperation } from '../../src/platform/semantic/batch'
import { compiledName } from '../../src/platform/semantic/decision-table-compile'
import type { ExpressionWorld } from '../../src/platform/semantic/expression-world'
import { indexWorld } from '../../src/platform/semantic/index-contributors'
import type { StoredFieldType, StoredNounType } from '../../src/platform/semantic/noun-type'
import type { Truth } from '../../src/platform/semantic/state-model/evaluate'
import type { Reason } from '../../src/platform/semantic/state-model/reasons'
import { createStepper, IN_MOMENT, type Step } from '../../src/platform/semantic/state-model/step'
import type { Rng } from './random-spec'
import { FEATURE, type Json, stateIndex, stateWorkspace } from './state-model'

// 「一次呼叫會怎樣」（17 §1.4、§1.5）的測試共用的：用名稱寫時刻、參數和挑的值，每一種可能寫成一行。

/** 不知道的值。 */
export const U = '?'

type Type = StoredNounType | StoredFieldType

/** 測試的寫法（名稱、enum 的傳輸值）→ 編譯後的寫法。 */
export function given(type: Type, value: unknown): unknown {
	if (value === U) return UNKNOWN_VALUE
	if (value === null) return null
	if (type.type === 'enum') return compiledName(type.values.find(item => item.value === value)!.id)
	if (type.type === 'list') return (value as readonly unknown[]).map(row => fields(type.fields, row as Json))
	return type.type === 'record' ? fields(type.fields, value as Json) : value
}
const fields = (own: readonly Readonly<{ id: string; key: string; type: Type }>[], row: Json) => Object.fromEntries(Object.entries(row).map(([key, cell]) => {
	const field = own.find(item => item.key === key)!
	return [compiledName(field.id), given(field.type, cell)]
}))

/** 反過來，寫成一段文字。 */
export function shown(type: Type, value: unknown): string {
	if (value === UNKNOWN_VALUE) return U
	if (value === null || value === undefined) return '-'
	if (type.type === 'enum') return type.values.find(item => compiledName(item.id) === value)!.value
	const row = (own: readonly Readonly<{ id: string; key: string; type: Type }>[], cells: Json) => `{${own.filter(field => Object.hasOwn(cells, compiledName(field.id))).map(field => `${field.key}:${shown(field.type, cells[compiledName(field.id)])}`).join(' ')}}`
	if (type.type === 'list') return `[${(value as readonly Json[]).map(item => row(type.fields, item)).join('')}]`
	return type.type === 'record' ? row(type.fields, value as Json) : String(value)
}

export type Asked = Readonly<{
	/** 存下來的名詞；沒有列的是不知道。 */
	now?: Json
	/** Lifecycle 的快照（第幾列，0 是初始狀態）。 */
	at?: Readonly<Record<string, number | typeof U>>
	params?: Json
	/** 結果的 key → 可以挑的值。`some` 是沒有列完。 */
	picks?: Readonly<Record<string, readonly Json[]>>
	some?: true
	exists?: (value: unknown) => Truth
	/** 每一個主體存的這個名詞，包括這次碰到的：名詞 → 主體的編號 → 值。沒有列的名詞是沒有全部放進來。 */
	all?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
	/** `now` 裡的是 `all` 的哪一個；引擎說不出名字時（`IN_MOMENT`）要扣掉它。 */
	mine?: string
	nouns?: readonly string[]
}>

export type StepSpace = Readonly<{
	world: ExpressionWorld
	id: (name: string) => string
	raw: (operation: string, asked?: Asked) => readonly Step[]
	/** 每一種可能一行：`結果 名詞=值 lifecycle=列`，不知道會變成什麼的前面有 `lost`，不確定的後面有 `~ 原因`。 */
	step: (operation: string, asked?: Asked) => readonly string[]
}>

export async function stepSpace(cleanup: string[], operations: readonly SemanticOperation[]): Promise<StepSpace> {
	const space = await stateWorkspace(cleanup, [FEATURE, ...operations])
	const world = indexWorld(await stateIndex(space))
	const names = new Map(Object.entries(space.ids).map(([alias, id]) => [id, alias.slice(4)]))
	const id = (name: string) => space.ids[`tmp:${name}`]!
	const values = (written: Json = {}) => new Map(Object.entries(written).map(([key, value]) => [id(key), given(world.noun(id(key))!.type!, value)]))
	const raw = (operation: string, { now, at = {}, params, picks, some, exists, all, mine, nouns }: Asked = {}) => createStepper(world, nouns ? { nouns: new Set(nouns.map(id)) } : {})({
		operation: id(operation),
		moment: { nouns: values(now), lifecycles: new Map(Object.entries(at).map(([key, row]) => [id(key), row === U ? UNKNOWN_VALUE : row as number])) },
		params: values(params),
		...(picks ? { picks: outcome => ({ options: (picks[outcome.key] ?? []).map(item => ({ values: values(item) })), complete: !some }) } : {}),
		...(all ? { others: (noun, subject) => {
			const values = all[names.get(noun)!]
			if (subject === IN_MOMENT && mine === undefined) throw new Error('Say which subject is in the moment')
			return values && Object.entries(values).filter(([own]) => own !== (subject === IN_MOMENT ? mine : subject)).map(([, value]) => given(world.noun(noun)!.type!, value))
		} } : {}),
		...(exists ? { exists: (_, value) => exists(value) } : {}),
	})
	const outcomes = new Map(world.operations().flatMap(operation => operation.outcomes.map(outcome => [outcome.id, outcome.key])))
	const because = (reasons: readonly Reason[]) => [...new Set(reasons.map(({ code, noun, nouns = [], lifecycle, lifecycles = [] }) => {
		const places = [...new Set([noun, ...nouns, lifecycle, ...lifecycles])].flatMap(item => item === undefined ? [] : names.get(item) ?? item)
		return `${code}${places.length > 0 ? `(${places.join(' ')})` : ''}`
	}))].sort().join(', ')
	return {
		world,
		id,
		raw,
		step: (operation, asked) => raw(operation, asked).map((step) => {
			const named = (map: ReadonlyMap<string, unknown>) => [...map].map(([noun, value]) => `${names.get(noun)}=${shown(world.noun(noun)!.type!, value)}`).sort()
			const what = step.kind === 'lost'
				? ['lost', ...(step.outcome === undefined ? [] : [outcomes.get(step.outcome)!]), ...named(step.picked), because(step.reasons)]
				: [outcomes.get(step.outcome)!, ...named(step.picked).map(item => `pick:${item}`), ...named(step.nouns), ...[...step.lifecycles].map(([lifecycle, row]) => `${names.get(lifecycle)}=${row === UNKNOWN_VALUE ? U : String(row)}`), ...(step.created === undefined ? [] : [`new:${names.get(step.created)}`])]
			return [...what, ...(step.doubts.length > 0 ? [`~ ${because(step.doubts)}`] : [])].join(' ')
		}).sort(),
	}
}

/** 隨機把一些地方換成不知道。 */
export function hidden({ chance }: Rng, value: unknown, share: number): unknown {
	if (chance(share)) return UNKNOWN_VALUE
	if (Array.isArray(value)) return value.map(row => Object.fromEntries(Object.entries(row as Json).map(([name, cell]) => [name, chance(share) ? UNKNOWN_VALUE : cell])))
	return value
}
/** 「知道比較少」的一步，說的有沒有包含實際的那一步。 */
export function covers(less: Step, real: Step): boolean {
	if (less.outcome !== real.outcome) return less.kind === 'lost' && less.outcome === undefined
	if (less.kind === 'lost') return true
	if (real.kind === 'lost') return false
	const fits = (known: unknown, value: unknown): boolean => {
		if (known === UNKNOWN_VALUE) return true
		if (Array.isArray(known)) return Array.isArray(value) && known.length === value.length && known.every((row, index) => fits(row, value[index]))
		if (typeof known === 'object' && known !== null) return typeof value === 'object' && value !== null && Object.keys(known).length === Object.keys(value).length && Object.entries(known).every(([name, cell]) => fits(cell, (value as Json)[name]))
		return known === value
	}
	return [...real.nouns].every(([noun, value]) => fits(less.nouns.get(noun), value)) && [...real.lifecycles].every(([lifecycle, row]) => fits(less.lifecycles.get(lifecycle), row))
}
