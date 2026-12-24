import { jsonPointer, type JsonObject } from '../../domain/validation'
import type { OperationAnchor } from './anchors'
import { definedByOf } from './defined-by'
import { columnReadStarts, targetNounsRead, type ReadStart } from './examples-check'
import { closureOf } from './expression-compile'
import { effectReferences, ruleEffects, type ExpressionReference, type RuleEffect } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { replaceable } from './list-map'
import { holdsInnerList, type StoredFieldType } from './noun-type'
import { returnedNouns } from './operation'
import type { CompositionFinding } from './operation-composition'
import { columnsLookedAt, tableDecidesOutcome } from './operation-table'
import { operationAnchoredRules } from './operation-under-test'

/**
 * 操作的 `returns`（邏輯格式擴充 3a，docs/rfc/research/logic-extension.md §4.1）：回傳的名詞操作前沒有值，所以用操作前的值算的地方——condition、permission 的 Predicate 和決定結果的
 * 決策表、`effect` 的 `set`——都不能讀它。validate 在讀它的地方報 B 級（`index-contributors.ts`），結論衝突的比對遇到這種內容時不下結論（`operation-conclusions.ts`），兩邊用這裡的同一份判斷。
 *
 * 列在 `returns`、卻沒有寫怎麼算的名詞（{@link returnedValueFindings}，§4.5）是未完成。
 */

/** 一個操作的任何一個結果會回傳的名詞。 */
export function operationReturnedNouns(world: ExpressionWorld, operationId: string): ReadonlySet<string> {
	return returnedNouns(world.operation(operationId)?.outcomes ?? [])
}

/** 這些引用讀到 `targets` 裡的哪些名詞（遞移：沿公式、Predicate、`definedBy` 和決策表的輸出）。 */
function referencesRead(world: ExpressionWorld, references: readonly ExpressionReference[], targets: ReadonlySet<string>): readonly string[] {
	const read = closureOf(world, [], references)
	const nouns = [...[...read.nouns].filter(noun => !read.typeOnly.has(noun)), ...read.substituted.keys()]
	return targetNounsRead(world, [...nouns.map((id): ReadStart => ({ kind: 'noun', id })), ...[...read.outputs].map((id): ReadStart => ({ kind: 'output', id }))], targets)
}

/** 一筆 `effect` 的 `set` 讀到的回傳的名詞和第一個讀它的位置。只寫不讀的目標不算（和 `prepareEffect` 相同，包括整份換掉的 list）；list 的 `map`、`edit` 讀它自己原來的值，算。 */
export function returnedReadByEffect(world: ExpressionWorld, effect: RuleEffect, returned: ReadonlySet<string>): ReadonlyMap<string, string> {
	const found = new Map<string, string>()
	if (returned.size === 0) return found
	const written = new Set(Object.keys(effect.set).map(noun => jsonPointer(`${effect.path}/set`, noun)))
	for (const reference of effectReferences(effect)) {
		if (reference.kind === 'noun' && written.has(reference.path)) continue
		for (const noun of referencesRead(world, [reference], returned)) if (!found.has(noun)) found.set(noun, reference.path)
	}
	return found
}

/** 一個 condition、permission 錨點讀到的回傳的名詞：連到的 Predicate，沒有寫 `predicate` 時是決定結果的決策表（D489 (2)）；只有文字的錨點不讀名詞。
 * 表錨在好幾個操作上時，操作欄確定不屬於這個操作的列不算：只有那些列看的欄，不影響這個操作的結果（{@link columnsLookedAt}）。
 */
export function returnedReadByCondition(world: ExpressionWorld, rule: string, data: Readonly<JsonObject>, anchor: OperationAnchor, returned: ReadonlySet<string>): readonly string[] {
	if (returned.size === 0 || (anchor.kind !== 'condition' && anchor.kind !== 'permission')) return []
	if (anchor.predicate !== undefined) return targetNounsRead(world, [{ kind: 'definition', id: anchor.predicate }], returned)
	const table = tableDecidesOutcome(data) ? world.decisionTableOf(rule) : undefined
	if (table === undefined) return []
	const looked = columnsLookedAt(table.table, data.anchors, anchor.operationId)
	return targetNounsRead(world, looked === undefined ? [{ kind: 'table', id: table.id }] : columnReadStarts(table, looked), returned)
}

/** 回傳的內容裡有算不出來的清單（docs/plan/phase-1.md 補格式組 3 的限制）：`record` 或清單的一筆裡面的清單，只能照抄原本的那一份，而回傳的名詞操作前沒有那一份。 */
export const NO_INNER_LIST = 'there is no way yet to write how a list inside a returned record or list item is computed'

/** 這個型別的值一定要給一份裡面的清單：必填的欄位裡有清單的 `record`（可以不給的清單寫得出「沒有」）。 */
const needsInnerList = (type: StoredFieldType | undefined): boolean => type?.type === 'record' && type.fields.some(field => !field.type.optional && (field.type.type === 'list' || needsInnerList(field.type)))

/**
 * 列在一個結果的 `returns`、卻沒有寫怎麼算的名詞（設計 §4.5；D 級，未完成，不擋 merge）：錨在這個結果上的 `effect` 都沒有設它，它也沒有 `definedBy`。模型不知道呼叫端拿到什麼，after 欄和
 * invariant 都不能驗。list 名詞整份換成一個清單公式；每一筆裡面還有清單，或有文字、整數、識別值的集合時不行，一定要給清單的 `record` 也不行，目前都沒有寫法，訊息照實說。
 *
 * `source: "environment"` 的結果照報：`operation.outcome_not_given` 不看它，是因為它發不發生由外部系統決定；發生之後回傳什麼還是規格的內容，`effect` 也可以錨在這種結果上。
 * 名詞不存在、種類不對、已刪除時不報（結構性引用的檢查另外報）；寫了 `definedBy` 但解析不到時也不報（名詞自己的診斷會說）。呼叫端先確認過操作的內容合法、沒有刪除。
 */
export function returnedValueFindings(world: ExpressionWorld, operationId: string): readonly CompositionFinding[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const rules = operation.outcomes.some(outcome => outcome.returns) ? operationAnchoredRules(world, operationId) : []
	return operation.outcomes.flatMap((outcome, position) => {
		const computed = new Set(rules.filter(entry => entry.anchors.some(anchor => anchor.kind === 'effect' && anchor.outcome === outcome.id)).flatMap(entry => ruleEffects(entry.data.expression).filter(effect => effect.outcome === outcome.id).flatMap(effect => Object.keys(effect.set))))
		return (outcome.returns ?? []).flatMap((id, at): readonly CompositionFinding[] => {
			const noun = world.noun(id)
			if (!noun || noun.deleted || computed.has(id) || definedByOf(noun.data) !== undefined) return []
			const shown = world.keyOf(id) ?? id
			const says = `The outcome ${outcome.key} returns ${shown}, and nothing says what its value is: no effect of this outcome sets it and it has no definedBy, so the model cannot check the value the caller gets`
			const anchored = 'in expression.effects of a Rule anchored on this outcome as effect'
			const unfinished = 'so this stays unfinished for now: say what it contains in the statement of a Rule'
			const fix = noun.type?.type === 'list'
				? replaceable(noun.type) ? `Set it to a list formula ({ formula: <name> }) ${anchored}` : `The items of ${shown} hold a list, or a set of texts, integers or refs, and a list with such items cannot be replaced by a formula yet, ${unfinished}`
				: needsInnerList(noun.type)
					? `${shown} has a list that must be given, and ${NO_INNER_LIST}, ${unfinished}`
					: `${noun.type ? 'Set' : `Give ${shown} a type, then set`} it ${anchored}, or give the noun a definedBy${holdsInnerList(noun.type) ? `; its list can only be left out ({ absent: true }), because ${NO_INNER_LIST}` : ''}`
			return [{ level: 'advisory', kind: 'unfinished', code: 'operation.return_not_computed', path: `/outcomes/${position}/returns/${at}`, target: id, message: `${says}. ${fix} (11 §2, §7.4, D463).` }]
		})
	})
}

/** 錨在這個操作上的 condition、permission 讀到的回傳的名詞。 */
export function returnedReadByConditions(world: ExpressionWorld, operationId: string): readonly string[] {
	const returned = operationReturnedNouns(world, operationId)
	if (returned.size === 0) return []
	return [...new Set(operationAnchoredRules(world, operationId).flatMap(entry => entry.anchors.flatMap(anchor => returnedReadByCondition(world, entry.rule, entry.data, anchor, returned))))].sort()
}
