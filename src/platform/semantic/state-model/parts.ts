import { jsonPointer, type JsonObject } from '../../../domain/validation'
import { anchorsOf, isLifecycleAnchor } from '../anchors'
import { definedByOf } from '../defined-by'
import { guardsOfLifecycle } from '../examples-check'
import { effectReferences, isListChange, type RuleEffect } from '../expression-format'
import type { ExpressionWorld, WorldOperation } from '../expression-world'
import { refReferences } from '../noun-type'
import type { StoredOutcome } from '../operation'
import { choiceRules } from '../operation-choices'
import { outcomeEffects } from '../operation-conclusions'
import { lifecycleTriggers } from '../operation-lifecycle'
import { columnsLookedAt, tableDecidesOutcome } from '../operation-table'
import { operationAnchoredRules } from '../operation-under-test'
import { mergeReads, readsOf, type Reads } from './reads'

/**
 * 一個操作拆成走狀態時要看的幾塊，各自讀到什麼（17 §1.3、§1.4）。只看寫法。有一塊讀不懂時（A、B 級的錯），主張另外因為 `spec_invalid` 沒有查完，這裡照讀得懂的部分。
 */

/** 一個 `condition` 或 `permission`：用 Predicate 寫的、決策表決定的，或只有文字的（`by` 是 `text`）。 */
export type ConditionPart = Readonly<{ kind: 'condition' | 'permission'; rule: string; outcome?: string | undefined; reads: Reads }> & (
	| Readonly<{ by: 'predicate'; predicate: string }>
	| Readonly<{ by: 'table'; table: string; columns: ReadonlySet<string> | undefined }>
	| Readonly<{ by: 'text' }>
)

/** 一個 `effect` 對一個名詞寫的內容。 */
export type EffectPart = Readonly<{ rule: string; effect: RuleEffect; entry: unknown; reads: Reads }>

export type OutcomePart = Readonly<{
	outcome: StoredOutcome
	/** 這個結果的 `choices` 的限制和 `effect` 裡，讀到的是這次給的或挑的，不是存下來的。 */
	given: ReadonlySet<string>
	/** `choices` 的限制。 */
	limits: readonly Readonly<{ rule: string; predicate: string; reads: Reads }>[]
	/** `changes` 列的名詞 → 改它的每一個 `effect`；沒有寫的是空的。`effect` 改了沒有列的（B 級）也列。 */
	changes: ReadonlyMap<string, readonly EffectPart[]>
}>

export type OperationParts = Readonly<{
	operation: WorldOperation
	params: ReadonlySet<string>
	conditions: readonly ConditionPart[]
	outcomes: readonly OutcomePart[]
	/** `ref` 型別的參數，和不是 `fresh` 的挑的值，指的清單：要看現在有哪幾筆（17 §1.3）。 */
	lists: ReadonlySet<string>
}>

const cache = new WeakMap<ExpressionWorld, Map<string, OperationParts>>()

export function operationParts(world: ExpressionWorld, id: string): OperationParts | undefined {
	let known = cache.get(world)
	if (!known) cache.set(world, known = new Map())
	let parts = known.get(id)
	const operation = world.operation(id)
	if (!parts && operation && !operation.deleted) known.set(id, parts = read(world, operation))
	return parts
}

function read(world: ExpressionWorld, operation: WorldOperation): OperationParts {
	const params = new Set((Array.isArray(operation.data.params) ? operation.data.params : []).filter((noun): noun is string => typeof noun === 'string'))
	const conditions = operationAnchoredRules(world, operation.id).flatMap(({ rule, data, anchors }) => anchors.flatMap((anchor): readonly ConditionPart[] => {
		const { kind, outcome, predicate } = anchor
		if (kind !== 'condition' && kind !== 'permission') return []
		const base = { kind, rule, outcome }
		if (predicate !== undefined) return [{ ...base, by: 'predicate', predicate, reads: readsOf(world, [{ definition: predicate }], params) }]
		const table = tableDecidesOutcome(data) ? world.decisionTableOf(rule) : undefined
		if (!table) return [{ ...base, by: 'text', reads: readsOf(world, []) }]
		const columns = columnsLookedAt(table.table, data.anchors, operation.id)
		return [{ ...base, by: 'table', table: table.id, columns, reads: readsOf(world, [{ table: table.id, columns }], params) }]
	}))
	const outcomes = operation.outcomes.map((outcome): OutcomePart => {
		const given = new Set([...params, ...(outcome.choices ?? []).map(choice => choice.noun)])
		const changes = new Map<string, EffectPart[]>(outcome.changes.map(noun => [noun, []]))
		for (const { rule, effect } of outcomeEffects(world, operation.id, outcome.id)) for (const [noun, entry] of Object.entries(effect.set)) {
			const part = { rule, effect, entry, reads: entryReads(world, effect, noun, entry, given) }
			changes.set(noun, [...changes.get(noun) ?? [], part])
		}
		const limits = choiceRules(world, operation.id, outcome.id).map(({ rule, predicate }) => ({ rule, predicate, reads: readsOf(world, [{ definition: predicate }], given) }))
		return { outcome, given, limits, changes }
	})
	const picked = operation.outcomes.flatMap(outcome => (outcome.choices ?? []).filter(choice => !choice.fresh).map(choice => choice.noun))
	const lists = new Set([...params, ...picked].flatMap(noun => refReferences(world.noun(noun)?.type).map(reference => reference.target)))
	return { operation, params, conditions, outcomes, lists }
}

/** 一個 `effect` 對一個名詞寫的內容讀到什麼。改的那個名詞自己：逐筆改清單要讀原本的那一份（存下來的，不是同名的參數），其他寫法不讀。 */
function entryReads(world: ExpressionWorld, effect: RuleEffect, noun: string, entry: unknown, given: ReadonlySet<string>): Reads {
	const own = jsonPointer(`${effect.path}/set`, noun)
	const references = effectReferences({ ...effect, set: { [noun]: entry } }).filter(reference => reference.path !== own)
	return mergeReads([readsOf(world, [{ references }], given), readsOf(world, isListChange(entry) ? [{ noun }] : [])])
}

/** 沒有寫 `effect`、也不是由定義算出的：做完之後是型別裡的任何一個值（17 §1.5）。 */
export const unwrittenChange = (world: ExpressionWorld, part: OutcomePart, noun: string): boolean => part.changes.get(noun)?.length === 0 && definedByOf(world.noun(noun)?.data) === undefined

/** 這個操作的 `effect` 讀到的，不管改的是哪一個名詞。 */
export const effectReads = (parts: OperationParts): readonly Reads[] => parts.outcomes.flatMap(outcome => [...outcome.changes.values()].flat().map(part => part.reads))

/** 條件、決策表和 `choices` 的限制讀到的。 */
export const guardReads = (parts: OperationParts): readonly Reads[] => [...parts.conditions.map(part => part.reads), ...parts.outcomes.flatMap(outcome => outcome.limits.map(limit => limit.reads))]

/** 一個環境事件（沒有操作觸發的，D463 (4)）：決策表的 `guards` 和只有文字的條件（那幾條 Rule）。好幾個條件都要成立。 */
export type EnvironmentEvent = Readonly<{ lifecycle: string; event: string; tables: readonly string[]; text: readonly string[]; reads: Reads }>

export function environmentEvents(world: ExpressionWorld, lifecycle: string): readonly EnvironmentEvent[] {
	const found = world.lifecycle(lifecycle)
	if (!found?.model || found.deleted) return []
	const triggers = lifecycleTriggers(world, lifecycle)
	const guards = guardsOfLifecycle(lifecycle, world)
	return [...found.model.publicEvents.keys()].filter(event => !triggers.has(event)).map((event) => {
		const tables = [...new Set(guards.filter(guard => guard.event === event).map(guard => guard.table.id))]
		const guarded = new Set(tables.map(table => world.decisionTable(table)?.rule))
		const text = world.rules().filter(rule => !world.ruleDeleted(rule.id) && !guarded.has(rule.id) && conditionOn(rule.data, lifecycle, event)).map(rule => rule.id)
		return { lifecycle, event, tables, text, reads: readsOf(world, tables.map(table => ({ table }))) }
	})
}

const conditionOn = (data: JsonObject, lifecycle: string, event: string): boolean => anchorsOf(data).some(anchor => isLifecycleAnchor(anchor) && anchor.kind === 'condition' && anchor.lifecycleId === lifecycle && anchor.event === event)
