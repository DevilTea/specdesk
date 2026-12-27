import { UNKNOWN_VALUE } from 'bedrock/expression'

import type { SemanticOperation } from '../../src/platform/semantic/batch'
import { compiledName } from '../../src/platform/semantic/decision-table-compile'
import type { ExpressionWorld } from '../../src/platform/semantic/expression-world'
import { indexWorld } from '../../src/platform/semantic/index-contributors'
import type { StoredFieldType, StoredNounType } from '../../src/platform/semantic/noun-type'
import type { Truth } from '../../src/platform/semantic/state-model/evaluate'
import type { Reason } from '../../src/platform/semantic/state-model/reasons'
import { createStepper, type Step } from '../../src/platform/semantic/state-model/step'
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
	const raw = (operation: string, { now, at = {}, params, picks, some, exists, nouns }: Asked = {}) => createStepper(world, nouns ? { nouns: new Set(nouns.map(id)) } : {})({
		operation: id(operation),
		moment: { nouns: values(now), lifecycles: new Map(Object.entries(at).map(([key, row]) => [id(key), row === U ? UNKNOWN_VALUE : row as number])) },
		params: values(params),
		...(picks ? { picks: outcome => ({ options: (picks[outcome.key] ?? []).map(item => ({ values: values(item) })), complete: !some }) } : {}),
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
