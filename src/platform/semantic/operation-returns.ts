import { jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import type { OperationAnchor } from './anchors'
import { definedByOf } from './defined-by'
import { columnReadStarts, nounsReadThrough, operationName, returnedOnlyAfter, targetNounsRead, type ReadStart } from './examples-check'
import { closureOf } from './expression-compile'
import { effectReferences, ruleEffects, type ExpressionReference, type RuleEffect } from './expression-format'
import type { ExpressionWorld, WorldOperation } from './expression-world'
import { replaceable } from './list-map'
import { holdsInnerList, type StoredFieldType } from './noun-type'
import { operationChoices, returnedNouns, type StoredOutcome } from './operation'
import type { CompositionFinding } from './operation-composition'
import { columnsLookedAt, tableDecidesOutcome } from './operation-table'
import { operationAnchoredRules, operationTestDependencies } from './operation-under-test'

/**
 * 操作的 `returns`（邏輯格式擴充 3a，docs/rfc/research/logic-extension.md §4.1、D515）。回傳的名詞裡有 `definedBy` 的，操作前、操作後都照定義算；沒有 `definedBy` 的操作前沒有值
 * （{@link returnedOnlyAfter}），所以用操作前的值算的地方——condition、permission 的 Predicate 和決定結果的決策表、`effect` 的 `set`——都不能讀它，沿定義讀到也算。validate 在讀它的地方報 B 級
 * （`index-contributors.ts`），結論衝突的比對遇到這種內容時不下結論（`operation-conclusions.ts`），兩邊用這裡的同一份判斷。
 *
 * 回傳的值不存下來，所以別的操作不能改它（{@link returnedElsewhereFindings}，B 級）。列在 `returns`、卻沒有寫怎麼算的名詞（{@link returnedValueFindings}，§4.5）是未完成；列在 `changes` 的一樣（{@link changedValueFindings}，D530）。
 */

/** 讀到的一個回傳的名詞：第一個讀它的位置（`effect`），和是經過哪些由定義算出的名詞讀到的（直接讀時是空的）。 */
export type ReturnedRead = Readonly<{ path: string; through: readonly string[] }>

/** 給人看的讀法：`receipt`，或 `remaining, which is computed from receipt`。 */
export function shownRead(world: ExpressionWorld, noun: string, through: readonly string[]): string {
	return [...through, noun].map(id => world.keyOf(id) ?? id).join(', which is computed from ')
}

/** 一筆引用是從哪裡開始讀的（{@link nounsReadThrough} 用）。 */
function referenceStart(reference: ExpressionReference): readonly ReadStart[] {
	if (reference.kind === 'noun' || reference.kind === 'output') return [{ kind: reference.kind, id: reference.target }]
	return reference.kind === 'formula' || reference.kind === 'predicate' ? [{ kind: 'definition', id: reference.target }] : []
}

/** 這些引用讀到 `targets` 裡的哪些名詞（遞移：沿公式、Predicate、`definedBy` 和決策表的輸出）。 */
export function referencesRead(world: ExpressionWorld, references: readonly ExpressionReference[], targets: ReadonlySet<string>): readonly string[] {
	const read = closureOf(world, [], references)
	const nouns = [...[...read.nouns].filter(noun => !read.typeOnly.has(noun)), ...read.substituted.keys()]
	return targetNounsRead(world, [...nouns.map((id): ReadStart => ({ kind: 'noun', id })), ...[...read.outputs].map((id): ReadStart => ({ kind: 'output', id }))], targets)
}

/** 一筆 `effect` 的 `set` 讀到的、只在操作後有值的名詞（`returned`）。只寫不讀的目標不算（和 `prepareEffect` 相同，包括整份換掉的 list）；list 的 `map`、`edit` 讀它自己原來的值，算。 */
export function returnedReadByEffect(world: ExpressionWorld, effect: RuleEffect, returned: ReadonlySet<string>): ReadonlyMap<string, ReturnedRead> {
	const found = new Map<string, ReturnedRead>()
	if (returned.size === 0) return found
	const written = new Set(Object.keys(effect.set).map(noun => jsonPointer(`${effect.path}/set`, noun)))
	for (const reference of effectReferences(effect)) {
		if (reference.kind === 'noun' && written.has(reference.path)) continue
		for (const noun of referencesRead(world, [reference], returned)) if (!found.has(noun)) found.set(noun, { path: reference.path, through: nounsReadThrough(world, referenceStart(reference), noun) })
	}
	return found
}

/** 一個 condition、permission 錨點讀到的、只在操作後有值的名詞（`returned`），和經過哪些名詞讀到的：連到的 Predicate，沒有寫 `predicate` 時是決定結果的決策表（D489 (2)）；只有文字的錨點不讀名詞。
 * 表錨在好幾個操作上時，操作欄確定不屬於這個操作的列不算：只有那些列看的欄，不影響這個操作的結果（{@link columnsLookedAt}）。
 */
export function returnedReadByCondition(world: ExpressionWorld, rule: string, data: Readonly<JsonObject>, anchor: OperationAnchor, returned: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> {
	if (returned.size === 0 || (anchor.kind !== 'condition' && anchor.kind !== 'permission')) return new Map()
	const starts = conditionStarts(world, rule, data, anchor)
	return new Map(targetNounsRead(world, starts, returned).map(noun => [noun, nounsReadThrough(world, starts, noun)]))
}

function conditionStarts(world: ExpressionWorld, rule: string, data: Readonly<JsonObject>, anchor: OperationAnchor): readonly ReadStart[] {
	if (anchor.predicate !== undefined) return [{ kind: 'definition', id: anchor.predicate }]
	const table = tableDecidesOutcome(data) ? world.decisionTableOf(rule) : undefined
	if (table === undefined) return []
	const looked = columnsLookedAt(table.table, data.anchors, anchor.operationId)
	return looked === undefined ? [{ kind: 'table', id: table.id }] : columnReadStarts(table, looked)
}

/**
 * 這個操作自己讀到 `targets` 裡的哪些名詞（遞移：沿公式、Predicate、`definedBy` 和決策表的輸出）：錨在它上面的 condition、permission（連到的 Predicate，或決定結果的決策表）、`effect`、`choice` 和 invariant。
 * 只當型別用的不算讀。
 */
export function readByOperation(world: ExpressionWorld, operationId: string, targets: ReadonlySet<string>): ReadonlySet<string> {
	const found = new Set<string>()
	if (targets.size === 0) return found
	const add = (nouns: Iterable<string>) => {
		for (const noun of nouns) found.add(noun)
	}
	for (const entry of operationAnchoredRules(world, operationId)) {
		for (const anchor of entry.anchors) {
			if (anchor.kind === 'invariant') add(anchor.predicate === undefined ? [] : targetNounsRead(world, [{ kind: 'definition', id: anchor.predicate }], targets))
			else if (anchor.kind === 'choice') add(anchor.predicate === undefined ? [] : targetNounsRead(world, [{ kind: 'definition', id: anchor.predicate }], targets))
			else add(returnedReadByCondition(world, entry.rule, entry.data, anchor, targets).keys())
		}
	}
	for (const effect of operationTestDependencies(world, operationId).effects) add(returnedReadByEffect(world, effect, targets).keys())
	return found
}

/**
 * 一個操作的一個結果的結論靠不靠 `targets` 裡的名詞，不算 invariant 自己讀的：選到結果的條件（condition、permission）、限制挑值的 `choice`，和這個結果的 `effect`
 * 讀到（遞移）就算。只看這個結果的 `effect`：別的結果改成什麼和這個結論無關。
 */
export function outcomeReads(world: ExpressionWorld, operationId: string, outcomeId: string, targets: ReadonlySet<string>): boolean {
	if (targets.size === 0) return false
	return operationAnchoredRules(world, operationId).some(entry => entry.anchors.some(anchor => anchor.kind === 'choice'
		? anchor.predicate !== undefined && targetNounsRead(world, [{ kind: 'definition', id: anchor.predicate }], targets).length > 0
		: returnedReadByCondition(world, entry.rule, entry.data, anchor, targets).size > 0))
		|| operationTestDependencies(world, operationId).effects.some(effect => effect.outcome === outcomeId && returnedReadByEffect(world, effect, targets).size > 0)
}

/** 回傳的內容裡有算不出來的清單（docs/plan/phase-1.md 補格式組 3 的限制）：`record` 或清單的一筆裡面的清單，只能照抄原本的那一份，而回傳的名詞操作前沒有那一份。 */
export const NO_INNER_LIST = 'there is no way yet to write how a list inside a returned record or list item is computed'

/** 這個型別的值一定要給一份裡面的清單：必填的欄位裡有清單的 `record`（可以不給的清單寫得出「沒有」）。 */
const needsInnerList = (type: StoredFieldType | undefined): boolean => type?.type === 'record' && type.fields.some(field => !field.type.optional && (field.type.type === 'list' || needsInnerList(field.type)))

/** 回傳的名詞的值寫不寫得出來（每一筆裡面還有清單的 list、一定要給清單的 `record` 目前沒有寫法）。 */
export const returnWritable = (type: StoredFieldType | undefined): boolean => type?.type === 'list' ? replaceable(type) : !needsInnerList(type)

/** 錨在一個結果上的 `effect` 設的名詞。 */
function nounsSet(world: ExpressionWorld, operationId: string, outcome: StoredOutcome): ReadonlySet<string> {
	return new Set(operationAnchoredRules(world, operationId).filter(entry => entry.anchors.some(anchor => anchor.kind === 'effect' && anchor.outcome === outcome.id)).flatMap(entry => ruleEffects(entry.data.expression).filter(effect => effect.outcome === outcome.id).flatMap(effect => Object.keys(effect.set))))
}

/**
 * 列在一個結果的 `changes`、卻沒有寫改成什麼的名詞（D530；D 級，未完成，不擋 merge）：錨在這個結果上的 `effect` 都沒有設它，它也沒有 `definedBy`。模型只知道它會變，不知道變成什麼，after 欄、讀它的
 * invariant 和操作後的值合不合型別都不能驗。哪些結果、哪些名詞要報和 {@link returnedValueFindings} 相同。清單和 `record` 裡面的清單可以照抄原本的，所以每一種型別都有寫法。
 */
export function changedValueFindings(world: ExpressionWorld, operationId: string): readonly CompositionFinding[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	return operation.outcomes.flatMap((outcome, position) => {
		const computed = nounsSet(world, operationId, outcome)
		// 系統挑的、回傳的名詞不能列在 `changes`（D524、D515）：同一個操作是 A 級，別的操作是 `operation.changes_chosen_noun`、`operation.changes_returned_noun`（B 級），已經報了。
		const { choices: picked, returns: returned } = nounUses(world)
		return outcome.changes.flatMap((id, at): readonly CompositionFinding[] => {
			const noun = world.noun(id)
			if (!noun || noun.deleted || computed.has(id) || picked.has(id) || returned.has(id) || definedByOf(noun.data) !== undefined) return []
			const shown = world.keyOf(id) ?? id
			const how = noun.type?.type === 'list' ? 'Say how the list changes ({ op: map }, { edit } or a list formula)' : noun.type ? 'Set it' : `Give ${shown} a type, then set it`
			return [{ level: 'advisory', kind: 'unfinished', code: 'operation.change_not_computed', path: `/outcomes/${position}/changes/${at}`, target: id, message: `The outcome ${outcome.key} changes ${shown}, and no effect of this outcome says to what, so nothing about its value after the operation is checked. ${how} in expression.effects of a Rule anchored on this outcome as effect (the statement alone cannot be checked), or take it out of the changes if the outcome leaves it as it was (11 §7.4, D530).` }]
		})
	})
}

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
	return operation.outcomes.flatMap((outcome, position) => {
		const computed = nounsSet(world, operationId, outcome)
		return (outcome.returns ?? []).flatMap((id, at): readonly CompositionFinding[] => {
			const noun = world.noun(id)
			if (!noun || noun.deleted || computed.has(id) || definedByOf(noun.data) !== undefined) return []
			const shown = world.keyOf(id) ?? id
			const says = `The outcome ${outcome.key} returns ${shown}, and nothing says what its value is: no effect of this outcome sets it and it has no definedBy, so the model cannot check the value the caller gets`
			const anchored = 'in expression.effects of a Rule anchored on this outcome as effect'
			const unfinished = 'so this stays unfinished for now: say what it contains in the statement of a Rule'
			const fix = noun.type?.type === 'list'
				? returnWritable(noun.type) ? `Set it to a list formula ({ formula: <name> }) ${anchored}` : `The items of ${shown} hold a list, or a set of texts, integers or refs, and a list with such items cannot be replaced by a formula yet, ${unfinished}`
				: !returnWritable(noun.type)
					? `${shown} has a list that must be given, and ${NO_INNER_LIST}, ${unfinished}`
					: `${noun.type ? 'Set' : `Give ${shown} a type, then set`} it ${anchored}, or give the noun a definedBy${holdsInnerList(noun.type) ? `; its list can only be left out ({ absent: true }), because ${NO_INNER_LIST}` : ''}`
			return [{ level: 'advisory', kind: 'unfinished', code: 'operation.return_not_computed', path: `/outcomes/${position}/returns/${at}`, target: id, message: `${says}. ${fix} (11 §2, §7.4, D463).` }]
		})
	})
}

const paramsOf = (data: Readonly<JsonObject>): readonly string[] => (Array.isArray(data.params) ? data.params : []).filter((noun): noun is string => typeof noun === 'string')

/** 名詞 → 把它列在 `returns`、`changes`、`params`、`choices` 的、沒有軟刪除的操作（照 ID 排序）。每份內容算一次。 */
type NounUses = Readonly<Record<'returns' | 'changes' | 'params' | 'choices', ReadonlyMap<string, readonly string[]>>>
const usesCache = new WeakMap<ExpressionWorld, NounUses>()

export function nounUses(world: ExpressionWorld): NounUses {
	const cached = usesCache.get(world)
	if (cached) return cached
	const operations = world.operations().filter(operation => !operation.deleted).sort((a, b) => a.id < b.id ? -1 : 1)
	const by = (nounsOf: (operation: WorldOperation) => Iterable<string>) => {
		const found = new Map<string, string[]>()
		for (const operation of operations) {
			for (const noun of new Set(nounsOf(operation))) {
				const list = found.get(noun)
				if (list) list.push(operation.id)
				else found.set(noun, [operation.id])
			}
		}
		return found
	}
	const uses: NounUses = { returns: by(item => returnedNouns(item.outcomes)), changes: by(item => item.outcomes.flatMap(outcome => outcome.changes)), params: by(item => paramsOf(item.data)), choices: by(item => operationChoices(item.outcomes)) }
	usesCache.set(world, uses)
	return uses
}

/**
 * 有 `definedBy` 的名詞列在 `params`（`operation.param_computed`，D552 (8)；B 級，擋 merge）：參數只能是呼叫的人給的值。別的操作也回傳它時由 {@link returnedElsewhereFindings} 報
 * （兩個操作各一筆），這裡不重複；名詞已軟刪除時只有「引用已刪除」那一筆。呼叫端先確認過這個操作的內容合法、沒有刪除。
 */
export function computedParamFindings(world: ExpressionWorld, operationId: string): readonly ReturnedElsewhereFinding[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const returned = nounUses(world).returns
	return paramsOf(operation.data).flatMap((id, at) => {
		const noun = world.noun(id)
		if (!noun || noun.deleted || definedByOf(noun.data) === undefined || (returned.get(id) ?? []).some(other => other !== operationId)) return []
		return [{ level: 'error' as const, code: 'operation.param_computed', path: `/params/${at}`, target: id, message: `The param ${world.keyOf(id) ?? id} is computed by its definedBy: ${GIVEN} (11 §2, D552).` }]
	})
}

/** 有 `definedBy` 的名詞不能當參數的理由和改法。 */
const GIVEN = 'the definition decides its value, not the caller. Leave it out of the params, and list what its definition reads that the caller gives'

/**
 * 一個操作回傳的名詞，別的操作不能存它、有 `definedBy` 的也不能當參數（D515；B 級，擋 merge）：
 * - `operation.changes_returned_noun`：別的操作把它列在 `changes`。回傳的值不存下來，要存就用另一個名詞。
 * - `operation.param_computed_returned_noun`：它有 `definedBy`，別的操作把它列在 `params`。它的值由定義決定，不是呼叫端給的。沒有 `definedBy` 的可以。
 *
 * 兩個操作各報一筆（和同名的 `validation.name_duplicate` 一樣）：一筆在 `changes`、`params` 的那一項，一筆在回傳它的 `returns` 的那一項，所以改了哪一邊、交接帶到哪一邊都看得到。已軟刪除的操作不算；同一個
 * 操作裡的重複是 A 級（`operation.ts`）。呼叫端先確認過這個操作的內容合法、沒有刪除。
 */
export function returnedElsewhereFindings(world: ExpressionWorld, operationId: string): readonly ReturnedElsewhereFinding[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const shown = (id: string) => world.keyOf(id) ?? id
	const list = (ids: readonly string[]) => `the operation${ids.length === 1 ? '' : 's'} ${ids.map(id => operationName(world, id)).join(', ')}`
	const computed = (noun: string) => definedByOf(world.noun(noun)?.data) !== undefined
	const CHANGED = 'a returned value belongs to that one call and is not stored, so no other operation changes it. Store it in another noun'
	const found: ReturnedElsewhereFinding[] = []
	const add = (finding: Readonly<{ code: string; path: string; target: string; message: string }>) => found.push({ ...finding, level: 'error', message: `${finding.message} (11 §2, D515).` })
	const uses = nounUses(world)
	const others = (list: keyof NounUses, noun: string) => (uses[list].get(noun) ?? []).filter(id => id !== operationId)
	// 這個操作改了、要呼叫端給別的操作回傳的名詞。
	for (const [position, outcome] of operation.outcomes.entries()) for (const [at, noun] of outcome.changes.entries()) {
		const by = others('returns', noun)
		if (by.length > 0) add({ code: 'operation.changes_returned_noun', path: `/outcomes/${position}/changes/${at}`, target: noun, message: `The outcome ${outcome.key} changes ${shown(noun)}, which ${list(by)} return${by.length === 1 ? 's' : ''}: ${CHANGED}` })
	}
	for (const [at, noun] of paramsOf(operation.data).entries()) {
		const by = computed(noun) ? others('returns', noun) : []
		if (by.length > 0) add({ code: 'operation.param_computed_returned_noun', path: `/params/${at}`, target: noun, message: `The param ${shown(noun)} is computed by its definedBy, and ${list(by)} return${by.length === 1 ? 's' : ''} it: ${GIVEN}` })
	}
	// 這個操作回傳的名詞，被別的操作改了、當成參數。
	for (const [position, outcome] of operation.outcomes.entries()) for (const [at, noun] of (outcome.returns ?? []).entries()) {
		const path = `/outcomes/${position}/returns/${at}`
		const changers = others('changes', noun)
		if (changers.length > 0) add({ code: 'operation.changes_returned_noun', path, target: noun, message: `The outcome ${outcome.key} returns ${shown(noun)}, which ${list(changers)} list${changers.length === 1 ? 's' : ''} in the changes: ${CHANGED}` })
		const takers = computed(noun) ? others('params', noun) : []
		if (takers.length > 0) add({ code: 'operation.param_computed_returned_noun', path, target: noun, message: `The outcome ${outcome.key} returns ${shown(noun)}, which ${list(takers)} list${takers.length === 1 ? 's' : ''} in the params, and it is computed by its definedBy: ${GIVEN}` })
	}
	return found
}

/** {@link returnedElsewhereFindings} 的一筆。 */
export type ReturnedElsewhereFinding = Diagnostic & Readonly<{ level: 'error'; target: string }>

/** 錨在這個操作上的 condition、permission 讀到的、這時還沒有值的名詞（`returned`；沒有給時是只在操作後有值的）。 */
export function returnedReadByConditions(world: ExpressionWorld, operationId: string, returned: ReadonlySet<string> = returnedOnlyAfter(world, operationId)): readonly string[] {
	if (returned.size === 0) return []
	return [...new Set(operationAnchoredRules(world, operationId).flatMap(entry => entry.anchors.flatMap(anchor => [...returnedReadByCondition(world, entry.rule, entry.data, anchor, returned).keys()])))].sort()
}
