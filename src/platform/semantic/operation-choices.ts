import { countExpressionPatternTexts } from 'bedrock/expression'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import type { OperationAnchor } from './anchors'
import { definedByOf } from './defined-by'
import { definitionGraph } from './definition-graph'
import { nounsReadThrough, operationName, returnedOnlyAfter, targetNounsRead } from './examples-check'
import { ruleEffects, type ExpressionReference, type RuleEffect } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { everyItem, listChange, MAPPED_ITEM, wholeFormula } from './list-map'
import { fieldValueType, type ListLookup, type StoredFieldType, type StoredListType, type StoredNounType } from './noun-type'
import { chosenNouns, operationChoices, outcomeRepaired, type StoredOutcome } from './operation'
import { nounUses, referencesRead, returnedReadByCondition, shownRead } from './operation-returns'
import { operationAnchoredRules } from './operation-under-test'
import { anyOf, isPresent, notOf } from './stored-conditions'

/**
 * 系統在一個結果裡自己挑的值（補格式組 3c；docs/rfc/research/logic-extension.md §4.3，D464、D490 (2)、D524）：結果的 `choices` 列出名詞，挑到的值要符合什麼有兩種寫法——錨在這個結果上的 `choice` Rule
 * （Predicate 讀到挑的名詞），和 `fresh: true`。
 *
 * **`fresh`**：和「這個結果的 `effect` 用 `edit.add` 加進去、直接拿它當識別值」的每一份清單現有的識別值都不同，也和同一個結果裡加進同一份清單的其他 `fresh` 不同。「直接」是識別值的運算式沿公式、由定義算出的
 * 名詞一路解開後正好是它（{@link resolvesTo}）。識別值是用它算出來的（`if` 的一支、加一、整份換成清單公式）時，看不出要和什麼不同：不能當成沒有事，也不能多給一個作者沒有寫的限制，所以提醒
 * （`operation.fresh_not_compared`，D 級），同一份清單另外也有直接用它的也一樣。識別值的型別和它不同、比不了的，和一份清單都沒有時，同樣提醒。
 * 型別的值會用完的（{@link valueSupply}）也可以是 `fresh`（D556 (7)）：避開的照樣只有上面這些，全部用掉就是挑不到。它可能和以前挑過、後來從清單裡移除的相同，這裡看不出來，
 * 所以靠它成立的主張多寫一句假設（`coverage.ts`），層級不變。D556 (1)–(6) 的規則只有走狀態時才用。
 *
 * **挑到的值什麼時候有**：選到挑它的結果時才有，只屬於這一次呼叫。condition、permission 和別的結果的 `effect`、`choice` 都不能讀它（B 級）。
 *
 * 證明怎麼用這些限制、有沒有「挑不到」在 `choice-checks.ts`。
 */

/** 一個 `fresh` 的名詞要和哪些清單的識別值不同；`unclear` 是識別值用它算出來、看不出要不要不同的清單，`unlike` 是直接用它、但型別不同而比不了的清單。 */
export type FreshUse = Readonly<{ noun: string; lists: readonly string[]; unclear: readonly string[]; unlike: readonly string[] }>

/** 運算式沿公式、由公式算出的名詞解開後正好是這個名詞。 */
export function resolvesTo(world: ExpressionWorld, value: unknown, noun: string): boolean {
	const seen = new Set<string>()
	let node = value
	while (isRecord(node) && Object.keys(node).length === 1) {
		let formula: string | undefined
		if (typeof node.noun === 'string') {
			if (node.noun === noun) return true
			const computed = definitionGraph(world).computed(node.noun)
			formula = computed?.kind === 'formula' ? computed.target : undefined
		}
		else if (typeof node.formula === 'string') formula = node.formula
		if (formula === undefined || seen.has(formula)) return false
		seen.add(formula)
		node = world.definition(formula)?.element.formula?.expression
	}
	return false
}

/** 錨在這個結果上的 `effect`（Rule 沒有刪除的）。 */
function effectsOn(world: ExpressionWorld, operationId: string, outcomeId: string): readonly RuleEffect[] {
	return operationAnchoredRules(world, operationId).flatMap(entry => entry.anchors.some(anchor => anchor.kind === 'effect' && anchor.outcome === outcomeId) ? ruleEffects(entry.data.expression).filter(effect => effect.outcome === outcomeId) : [])
}

/** 這個名詞和清單的識別值比不比得了：同一種型別；enum 要是同一份（值的 ID 相同）。 */
function comparesWithIdentity(world: ExpressionWorld, noun: string, list: string): boolean {
	const type = world.noun(list)?.type
	const identity = type?.type === 'list' ? fieldValueType(type.fields.find(field => field.id === type.identity)?.type, world.lists) : undefined
	const own = fieldValueType(world.noun(noun)?.type as StoredFieldType | undefined, world.lists)
	if (identity === undefined || identity.type !== own?.type) return false
	const values = (item: StoredNounType) => item.type === 'enum' ? item.values.map(value => value.id).sort().join() : ''
	return values(identity) === values(own)
}

/** 一個結果的 `fresh` 名詞和它們的清單（見檔頭）。 */
export function freshUses(world: ExpressionWorld, operationId: string, outcome: StoredOutcome): readonly FreshUse[] {
	const fresh = (outcome.choices ?? []).filter(choice => choice.fresh).map(choice => choice.noun)
	if (fresh.length === 0) return []
	const effects = effectsOn(world, operationId, outcome.id)
	return fresh.map((noun) => {
		const lists = new Set<string>()
		const unclear = new Set<string>()
		const unlike = new Set<string>()
		for (const effect of effects) {
			for (const [list, entry] of Object.entries(effect.set)) {
				const type = world.noun(list)?.type
				if (type?.type !== 'list' || type.identity === undefined) continue
				const { identity } = type
				const formula = wholeFormula(entry)
				if (formula !== undefined) {
					if (readsNoun(world, { formula }, noun)) unclear.add(list)
					continue
				}
				const change = listChange(entry)
				for (const item of change?.add ?? []) {
					const value = isRecord(item) && isRecord(item.record) ? item.record[identity] : undefined
					if (value === undefined) continue
					if (resolvesTo(world, value, noun)) (comparesWithIdentity(world, noun, list) ? lists : unlike).add(list)
					else if (readsNoun(world, value, noun)) unclear.add(list)
				}
				// 改掉原有的一筆的識別值，不是加進去一筆。
				const renamed = change?.change?.set[identity]
				if (renamed !== undefined && readsNoun(world, renamed, noun)) unclear.add(list)
			}
		}
		return { noun, lists: [...lists].sort(), unclear: [...unclear].sort(), unlike: [...unlike].sort() }
	})
}

/** 運算式（遞移）讀到這個名詞：只看它提到的名詞、公式、Predicate 和輸出（不必知道那一筆是哪一份清單的）。 */
export function readsNoun(world: ExpressionWorld, value: unknown, noun: string): boolean {
	let known = readCache.get(world)
	if (!known) readCache.set(world, known = new Map())
	const key = `${noun}${JSON.stringify(value)}`
	let found = known.get(key)
	if (found === undefined) known.set(key, found = computeReads(world, value, noun))
	return found
}

const readCache = new WeakMap<ExpressionWorld, Map<string, boolean>>()

function computeReads(world: ExpressionWorld, value: unknown, noun: string): boolean {
	const references: ExpressionReference[] = []
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) node.forEach(visit)
		if (!isRecord(node)) return
		for (const kind of ['noun', 'formula', 'predicate', 'output'] as const) if (typeof node[kind] === 'string') references.push({ path: '', kind, target: node[kind], definition: 'fresh' })
		Object.values(node).forEach(visit)
	}
	visit(value)
	return referencesRead(world, references, new Set([noun])).length > 0
}

/** `fresh` 的限制寫成的條件（存放格式的 Predicate）：每一個是一份清單、或同一份清單裡的兩個名詞。 */
export function freshConditions(world: ExpressionWorld, operationId: string, outcome: StoredOutcome): readonly unknown[] {
	const uses = freshUses(world, operationId, outcome)
	const typeOf = (noun: string) => world.noun(noun)?.type?.type
	const found: unknown[] = []
	for (const { noun, lists } of uses) {
		for (const list of lists) {
			const type = world.noun(list)!.type as StoredListType
			const apart = everyItem(list, { op: 'neq', args: [{ field: type.identity, of: MAPPED_ITEM }, { noun }] })
			found.push(type.optional ? anyOf([notOf(isPresent({ noun: list })), apart]) : apart)
		}
	}
	for (const [at, left] of uses.entries()) {
		for (const right of uses.slice(at + 1)) {
			if (typeOf(left.noun) === typeOf(right.noun) && left.lists.some(list => right.lists.includes(list))) found.push({ op: 'neq', args: [{ noun: left.noun }, { noun: right.noun }] })
		}
	}
	return found
}

/** 一條 `choice` 限制：Rule、錨點的位置和 Predicate。 */
export type ChoiceRule = Readonly<{ rule: string; index: number; predicate: string }>

/** 錨在這個結果上的 `choice`（Predicate 存在、沒有刪除的）。 */
export function choiceRules(world: ExpressionWorld, operationId: string, outcomeId: string): readonly ChoiceRule[] {
	return operationAnchoredRules(world, operationId).flatMap(entry => entry.anchors.flatMap((anchor) => {
		if (anchor.kind !== 'choice' || anchor.outcome !== outcomeId || anchor.predicate === undefined) return []
		const definition = world.definition(anchor.predicate)
		return definition?.kind === 'predicate' && !definition.deleted ? [{ rule: entry.rule, index: anchor.index, predicate: anchor.predicate }] : []
	}))
}

/** 這個 Predicate（遞移）讀到 `nouns` 裡的哪些。 */
export const predicateReads = (world: ExpressionWorld, predicate: string, nouns: ReadonlySet<string>): readonly string[] => targetNounsRead(world, [{ kind: 'definition', id: predicate }], nouns)

/** 能寫 `fresh` 的型別（D556 (2)、(7)）：一定有值的文字、整數、enum、`boolean` 或 ref。 */
const FRESH_KINDS: ReadonlySet<string> = new Set(['text', 'integer', 'enum', 'boolean', 'ref'])
const canBeFresh = (type: StoredNounType | undefined): boolean => type !== undefined && FRESH_KINDS.has(type.type) && !type.optional

/** 有限但是超過這麼多個值的，當成用不完（D564 (4)）。 */
const ENDLESS = 2n ** 64n
/** 沒有寫樣式的文字：一行裡的任何字元。 */
const ANY_TEXT = '.*'

/** 這個型別的值用不用得完（17 §1.1〔共識：D556、D564 (4)〕）；ref 看它指的識別欄位。
 *
 * - `runsOut`：enum、`boolean`、上下限都有寫的整數，和不超過 2 的 64 次方個值的文字（同時符合 `pattern` 和 `maxLength` 的有幾個）。
 * - `treatedAsEndless`：值有限、但是更多的文字，例如 UUID，當成用不完，證據要列假設。
 * - `endless`：用不完的。
 * - `unknown`：樣式太複雜，算不出符合的有幾個。只看一次呼叫的檢查照用不完的做，證據要列假設。
 */
export function valueSupply(type: StoredNounType | StoredFieldType | undefined, lists: ListLookup): 'runsOut' | 'treatedAsEndless' | 'endless' | 'unknown' {
	const own = fieldValueType(type as StoredFieldType | undefined, lists)
	if (own?.type === 'enum' || own?.type === 'boolean') return 'runsOut'
	if (own?.type === 'integer') return own.min !== undefined && own.max !== undefined ? 'runsOut' : 'endless'
	if (own?.type !== 'text') return 'endless'
	return textSupply(own.pattern, own.maxLength)
}

/** 算過的文字型別：樣式太複雜時要走到步數的上限，同一個型別不重複算。 */
const textSupplies = new Map<string, ReturnType<typeof valueSupply>>()
const TEXT_SUPPLY_LIMIT = 256

function textSupply(pattern: string | undefined, maxLength: number | undefined): ReturnType<typeof valueSupply> {
	const key = `${maxLength ?? ''}:${pattern ?? ''}`
	const known = textSupplies.get(key)
	if (known) return known
	const count = countExpressionPatternTexts(pattern ?? ANY_TEXT, { ...(maxLength === undefined ? {} : { maxLength }), atMost: ENDLESS })
	const supply = count === undefined ? 'unknown' : count === 'infinite' ? 'endless' : count === 'more' ? 'treatedAsEndless' : 'runsOut'
	if (textSupplies.size >= TEXT_SUPPLY_LIMIT) textSupplies.clear()
	textSupplies.set(key, supply)
	return supply
}

/** {@link choiceFindings} 的一筆。 */
export type ChoiceFinding = Diagnostic & Readonly<{ target: string }> & Readonly<{ level: 'error' } | { level: 'advisory'; kind: DiagnosticKind }>

/**
 * 一個操作的 `choices` 的檢查（D524；呼叫端先確認過這個操作的內容合法、沒有刪除）：
 * - B 級：沒有 `fresh`、也沒有讀到它的 `choice` Rule（`operation.choice_unconstrained`）；有 `definedBy`（`operation.choice_computed`）；`fresh` 的型別不對（{@link FRESH_KINDS}，`operation.fresh_type`）；
 *   別的操作把它列在 `changes`（`operation.changes_chosen_noun`，兩個操作各報一筆，比照 D515）。
 * - D 級：`fresh` 看不出要和什麼不同（`operation.fresh_not_compared`，見檔頭）。
 *
 * 名詞不存在、不是名詞或已刪除時不報（結構性引用的檢查另外報）。
 */
export function choiceFindings(world: ExpressionWorld, operationId: string): readonly ChoiceFinding[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const found: ChoiceFinding[] = []
	const shown = (id: string) => world.keyOf(id) ?? id
	const others = (field: 'changes' | 'choices', noun: string) => (nounUses(world)[field].get(noun) ?? []).filter(other => other !== operationId)
	const list = (ids: readonly string[]) => `the operation${ids.length === 1 ? '' : 's'} ${ids.map(id => operationName(world, id)).join(', ')}`
	const STORED = 'a picked value belongs to the one call that picks it and is not stored, so no other operation changes it. Store it in another noun'
	for (const [position, outcome] of operation.outcomes.entries()) {
		for (const [at, noun] of outcome.changes.entries()) {
			const by = others('choices', noun)
			if (by.length > 0) found.push({ level: 'error', code: 'operation.changes_chosen_noun', path: `/outcomes/${position}/changes/${at}`, target: noun, message: `The outcome ${outcome.key} changes ${shown(noun)}, which ${list(by)} let${by.length === 1 ? 's' : ''} the system pick: ${STORED} (11 §2, D524).` })
		}
		if (!outcome.choices || outcomeRepaired(outcome)) continue
		const rules = choiceRules(world, operationId, outcome.id)
		const uses = new Map(freshUses(world, operationId, outcome).map(use => [use.noun, use]))
		for (const [at, { noun: id, fresh }] of outcome.choices.entries()) {
			const noun = world.noun(id)
			if (!noun || noun.deleted) continue
			const path = `/outcomes/${position}/choices/${at}`
			const add = ({ code, message, where = '/noun' }: Readonly<{ code: string; message: string; where?: string }>) => found.push({ level: 'error', code, path: `${path}${where}`, target: id, message: `${message} (11 §2, D524).` })
			const changers = others('changes', id)
			if (changers.length > 0) add({ code: 'operation.changes_chosen_noun', message: `The outcome ${outcome.key} lets the system pick ${shown(id)}, which ${list(changers)} list${changers.length === 1 ? 's' : ''} in the changes: ${STORED}` })
			if (definedByOf(noun.data) !== undefined) add({ code: 'operation.choice_computed', message: `The outcome ${outcome.key} lets the system pick ${shown(id)}, which has a definedBy: the definition decides its value, so there is nothing to pick. Remove the definedBy and state the limits in a choice Rule, or take it out of the choices` })
			if (!fresh) {
				if (!rules.some(rule => predicateReads(world, rule.predicate, new Set([id])).length > 0)) add({ code: 'operation.choice_unconstrained', message: `The outcome ${outcome.key} lets the system pick ${shown(id)}, and nothing limits the pick, so any value would conform. Write a Rule with a Predicate that reads ${shown(id)} and anchor it as { operationId, kind: "choice", outcome: ${outcome.key}, predicate }, or write fresh: true when it is a new identity` })
				continue
			}
			if (!canBeFresh(noun.type)) {
				add({ code: 'operation.fresh_type', message: `${shown(id)} is fresh, so it must be able to be the identity of a new item: a text, integer, enum or boolean noun that always has a value${noun.type?.optional ? '. Remove optional from its type, or remove fresh and state the limits in a choice Rule' : ''}`, where: '/fresh' })
				continue
			}
			const use = uses.get(id)!
			const remind = (message: string, target = id) => found.push({ level: 'advisory', kind: 'unfinished', code: 'operation.fresh_not_compared', path: `${path}/fresh`, target, message: `${message} (11 §2, D524).` })
			const FIX = `Use { noun: ${shown(id)} } itself as the identity of the item an effect adds with edit.add, or state what it must differ from in a choice Rule`
			for (const other of use.unclear) remind(`${shown(id)} is fresh, and the effects of the outcome ${outcome.key} compute identities of ${shown(other)} from it without using it directly, so whether those must differ from the identities ${shown(other)} already has is not known, and nothing is assumed about them. ${FIX}`, other)
			for (const other of use.unlike) remind(`${shown(id)} is fresh, and the effects of the outcome ${outcome.key} use it as the identity of an item of ${shown(other)}, whose identities have another type, so the two cannot be compared and nothing is assumed about it. Give ${shown(id)} the type of that identity`, other)
			if (use.lists.length === 0 && use.unclear.length === 0 && use.unlike.length === 0) remind(`${shown(id)} is fresh, and no effect of the outcome ${outcome.key} adds an item with it as the identity, so there is nothing it must differ from and nothing is checked. ${FIX}`)
		}
	}
	return found
}

// ---- 讀到還沒挑的名詞、沒有來源的名詞（Rule 那一邊，B 級）----

/**
 * 這個操作裡沒有來源的名詞（D528）：別的操作讓系統挑的，這個操作自己沒有列在 `params`、`changes`、`returns`、`choices`，也沒有任何操作把它列在 `changes`（所以不是存著的資料）。挑到的值只屬於挑它的
 * 那一次呼叫，這裡讀到的是什麼沒有人給。有 `definedBy` 的照定義算，不算（列在 `choices` 另外報 `operation.choice_computed`）。清單的形狀不對（手改 Git）時不知道列了什麼，不判斷。
 *
 * 要看別的操作，主張切出來的內容（`claim-slice.ts`）沒有它們，所以證明裡不能用：由 validate 報，覆蓋另外不採用讀到它的 invariant 的證明。
 */
export function unsourcedNouns(world: ExpressionWorld, operationId: string): ReadonlySet<string> {
	const operation = world.operation(operationId)
	const uses = nounUses(world)
	if (!operation || operation.deleted || uses.choices.size === 0 || operation.outcomes.some(outcomeRepaired)) return new Set()
	const listed = (noun: string) => uses.changes.has(noun) || (['params', 'returns', 'choices'] as const).some(field => uses[field].get(noun)?.includes(operationId) === true)
	return new Set([...uses.choices.keys()].filter(noun => !listed(noun) && definedByOf(world.noun(noun)?.data) === undefined))
}

/**
 * 證明說不準值從哪裡來的名詞，讀到它們的 invariant 的證明不升覆蓋的層級（11 §2；D523 (2)、D528）：{@link unsourcedNouns}，加上有 `definedBy` 又被某個操作挑的。後者照定義算還是照挑的算說不清楚
 * （挑它的操作上報 `operation.choice_computed`），哪一個操作的 invariant 讀到都一樣。
 */
export function unprovableNouns(world: ExpressionWorld, operationId: string): ReadonlySet<string> {
	return new Set([...unsourcedNouns(world, operationId), ...computedPicks(world)])
}

/** 有 `definedBy` 又被某個操作挑的名詞（`operation.choice_computed`）。 */
export function computedPicks(world: ExpressionWorld): ReadonlySet<string> {
	return new Set([...nounUses(world).choices.keys()].filter(noun => definedByOf(world.noun(noun)?.data) !== undefined))
}

/** 錨在操作上的一筆錨點（`effect` 以外）讀到 `nouns` 裡的哪些，和經過哪些名詞讀到的：連到的 Predicate，或決定結果的決策表。 */
export function nounsReadByAnchor(world: ExpressionWorld, rule: string, data: Readonly<JsonObject>, anchor: OperationAnchor, nouns: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> {
	if (anchor.kind !== 'invariant' && anchor.kind !== 'choice') return returnedReadByCondition(world, rule, data, anchor, nouns)
	const { predicate } = anchor
	if (nouns.size === 0 || predicate === undefined) return new Map()
	return new Map(predicateReads(world, predicate, nouns).map(noun => [noun, nounsReadThrough(world, [{ kind: 'definition', id: predicate }], noun)]))
}

/** 一筆 `effect` 讀到、但它的結果沒有挑的名詞（這個操作別的結果才挑）。 */
export const unpickedByEffect = (world: ExpressionWorld, operationId: string, outcomeId: string): ReadonlySet<string> => {
	const outcomes = world.operation(operationId)?.outcomes ?? []
	const own = new Set(chosenNouns(outcomes.find(outcome => outcome.id === outcomeId)))
	return new Set([...operationChoices(outcomes)].filter(noun => !own.has(noun)))
}

/** 一筆 `choice` 錨點的檢查：讀不到這個結果挑的名詞，或讀到這時還沒有值的名詞。 */
export function choiceAnchorFindings(world: ExpressionWorld, anchor: OperationAnchor, path: string): readonly Readonly<{ code: string; path: string; target: string; message: string }>[] {
	const outcome = world.operation(anchor.operationId)?.outcomes.find(item => item.id === anchor.outcome)
	if (anchor.kind !== 'choice' || !outcome || outcomeRepaired(outcome) || anchor.predicate === undefined || world.definition(anchor.predicate)?.kind !== 'predicate') return []
	const { predicate } = anchor
	const at = `${path}/predicate`
	const shown = (id: string) => world.keyOf(id) ?? id
	const own = new Set(chosenNouns(outcome))
	const through = (noun: string) => shownRead(world, noun, nounsReadThrough(world, [{ kind: 'definition', id: predicate }], noun))
	return [
		...(predicateReads(world, predicate, own).length > 0
			? []
			: [{ code: 'anchor.choice_reads_no_choice', path: at, target: predicate, message: own.size === 0
					? `The outcome ${outcome.key} lets the system pick nothing, so there is nothing for this choice Rule to limit. List the picked nouns in its choices: [{ noun }] (11 §7.3, D524).`
					: `The Predicate ${shown(predicate)} reads none of the nouns the outcome ${outcome.key} lets the system pick (${[...own].map(shown).join(', ')}), so it limits no pick; it would only leave out inputs. State what must hold before the operation in a condition instead (11 §7.3, D524).` }]),
		...predicateReads(world, predicate, unpickedByEffect(world, anchor.operationId, outcome.id)).map(noun => ({ code: 'anchor.operation_reads_chosen_noun', path: at, target: noun, message: `This choice of the outcome ${outcome.key} reads ${through(noun)}, which only another outcome lets the system pick, so it has no value here (11 §7.3, D524).` })),
		...predicateReads(world, predicate, returnedOnlyAfter(world, anchor.operationId)).map(noun => ({ code: 'anchor.operation_reads_returned_noun', path: at, target: noun, message: `This choice of the outcome ${outcome.key} reads ${through(noun)}, which an outcome of that operation returns; a value is picked before the effects are applied, and a returned value exists only after them. Read what ${shown(noun)} is computed from instead (11 §2, §7.3, D524).` })),
	]
}

/** {@link choiceAnchorFindings}、`effect`、condition 讀到不能讀的名詞時，前提說不清楚：原因；沒有時是 undefined。 */
export function misreadPick(world: ExpressionWorld, operationId: string, outcomeId: string): string | undefined {
	const outside = new Set([...unpickedByEffect(world, operationId, outcomeId), ...returnedOnlyAfter(world, operationId)])
	const nouns = [...new Set(choiceRules(world, operationId, outcomeId).flatMap(rule => predicateReads(world, rule.predicate, outside)))].sort()
	return nouns.length === 0 ? undefined : `a choice of the outcome reads ${nouns.map(noun => world.keyOf(noun) ?? noun).join(', ')}, which has no value when the system picks (validate reports it)`
}
