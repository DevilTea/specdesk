import { jsonPointer, type JsonObject } from '../../domain/validation'
import type { OperationAnchor } from './anchors'
import { targetNounsRead, type ReadStart } from './examples-check'
import { closureOf } from './expression-compile'
import { effectReferences, type ExpressionReference, type RuleEffect } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { returnedNouns } from './operation'
import { tableDecidesOutcome } from './operation-table'
import { operationAnchoredRules } from './operation-under-test'

/**
 * 操作的 `returns`（邏輯格式擴充 3a，docs/rfc/research/logic-extension.md §4.1）：回傳的名詞操作前沒有值，所以用操作前的值算的地方——condition、permission 的 Predicate 和決定結果的
 * 決策表、`effect` 的 `set`——都不能讀它。validate 在讀它的地方報 B 級（`index-contributors.ts`），結論衝突的比對遇到這種內容時不下結論（`operation-conclusions.ts`），兩邊用這裡的同一份判斷。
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

/** 一筆 `effect` 的 `set` 讀到的回傳的名詞和第一個讀它的位置。只寫不讀的目標不算（和 `prepareEffect` 相同）；list 的 `map` 讀它自己原來的值，算。 */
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

/** 一個 condition、permission 錨點讀到的回傳的名詞：連到的 Predicate，沒有寫 `predicate` 時是決定結果的決策表（D489 (2)）；只有文字的錨點不讀名詞。 */
export function returnedReadByCondition(world: ExpressionWorld, rule: string, data: Readonly<JsonObject>, anchor: OperationAnchor, returned: ReadonlySet<string>): readonly string[] {
	if (returned.size === 0 || (anchor.kind !== 'condition' && anchor.kind !== 'permission')) return []
	if (anchor.predicate !== undefined) return targetNounsRead(world, [{ kind: 'definition', id: anchor.predicate }], returned)
	const table = tableDecidesOutcome(data) ? world.decisionTableOf(rule)?.id : undefined
	return table === undefined ? [] : targetNounsRead(world, [{ kind: 'table', id: table }], returned)
}

/** 錨在這個操作上的 condition、permission 讀到的回傳的名詞。 */
export function returnedReadByConditions(world: ExpressionWorld, operationId: string): readonly string[] {
	const returned = operationReturnedNouns(world, operationId)
	if (returned.size === 0) return []
	return [...new Set(operationAnchoredRules(world, operationId).flatMap(entry => entry.anchors.flatMap(anchor => returnedReadByCondition(world, entry.rule, entry.data, anchor, returned))))].sort()
}
