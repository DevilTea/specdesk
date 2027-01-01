import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord, type JsonObject } from '../../domain/validation'
import type { DerivedIndex } from '../derived-index/index'
import { FIXTURE_NOUN_FIELD, FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { anchorsOf, isNounAnchor, isOperationAnchor, operationAnchoredNodes } from './anchors'
import { decisionTableReferences } from './decision-table'
import { EXAMPLES_FIELD, examplesOf, exampleColumnKind, exampleColumnTarget, type StoredExamples } from './examples'
import { claimReferences, ruleClaims, type RuleClaim } from './claim-format'
import { exampleInputTables, guardsOnPath, invariantRowScope, nounsReadBy, operationLifecycles } from './examples-check'
import { worldOutputs } from './examples-columns'
import { eventPathOf, type EventPath } from './event-path'
import { closureOf } from './expression-compile'
import { effectReferences, type ExpressionReference, formulaTypeReferences, ruleEffects, storedPredicateReferences, walkNode, walkPredicate, walkProperty } from './expression-format'
import type { ExpressionWorld, WorldDefinition, WorldProperty } from './expression-world'
import { indexExampleLifecycles, indexInvariantAnchors, indexWorld } from './index-contributors'
import type { InvariantAnchor, InvariantAnchorIndex } from './invariant-anchors'
import { lifecycleElementsDigest } from './lifecycle-elements'
import { definedByOf } from './defined-by'
import { typeReferences } from './noun-type'
import { operationNouns, operationOutcomes, withoutListOrder } from './operation'
import { choiceRules } from './operation-choices'
import { operationAnchoredRules, operationTestDependencies, operationUnderTest, type OperationLookup } from './operation-under-test'
import { lifecycleTriggers } from './operation-lifecycle'
import { LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD } from './schema'
import { relevantTo } from './state-model/relevant'

/**
 * 公式和 Predicate 的遞移 Impact（W-03d；21 §5「值的語意改變沿依賴遞移」〔共識：D330〕〔推得：D330、D359〕，D147）。
 *
 * - **依賴圖**：節點是名詞、公式、Predicate、決策表（W-03e）、例子列（W-03f，以列為單位，D357）；公式和 Predicate 的邊是運算式的引用：`noun`、`formula`、
 *   `predicate`、`sum` 的 `list`、公式型別的 `{ noun }`、`{ field }` 所在的 list 名詞、enum 字面值所屬的名詞或公式。這就是編譯後
 *   `getExpressionDependencies` 的直接依賴（測試比對），公式直接寫的型別另外加上 `of` 和 ref 指到的名詞（下面「建模擴充的邊」）。決策表的邊是欄的來源（名詞、公式、Predicate）和輸出的 `{ noun }`（設計第三版 §4.2）；
 *   Lifecycle 欄是對 Lifecycle 資源的直接引用，照 D147 已經在 Impact 裡。都從存放的格式算，所以有錯、編譯不過的定義照樣算得出 Impact。整個
 *   Workspace 一張圖，從衍生索引算。
 * - **建模擴充的邊**（21 §5〔共識：D468〕）：名詞到它的 `definedBy`（公式、Predicate，或輸出所在的決策表）；`set` 名詞（包括 list 欄位的集合）到它的 `of`；list 名詞到它的
 *   ref 欄位指到的 list 名詞（D467 (2)）；公式直接寫的型別的 `of` 和 ref 也一樣；公式、Predicate 和決策表的
 *   輸入欄到 `{ output }` 的輸出所在的決策表（輸出不是節點，算到持有它的表，和例子表的輸出欄一致）。名詞的值包括 `definedBy`（{@link valueDigest}）。
 *   這樣「定義改了 → 由它算出的名詞 → 讀那個名詞的公式、決策表、例子列」沿同一張圖遞移，交接（D362）和矛盾檢查的範圍也用同一份（{@link valueDependencies}）。
 * - **值的語意改變**（{@link valueDigest}）：名詞的 `type`（包括單位、欄位的 `key`、enum 的 `value`；不含元素的 `title`，那是說明文字）；
 *   公式的 `type` 和運算式；Predicate 的運算式；決策表的欄、輸出的 ID 和型別、hit policy、`deny`、規則（ID、`when`、`then`，順序）、不可能的
 *   組合（ID、`when`）和 guard（不含 `key`、`title`、理由，11 §2〔推得：D147、D330〕、設計第三版 §4.2）；定義出現、消失，或實際的刪除狀態改變（Feature 軟刪除、復原時，它底下 Rule 的定義也算）。只改 `key`、`title`、statement 是說明文字，不在這裡：
 *   那照 D147 只讓直接引用的一方受影響（`impact.ts` 的反向查詢，包括引用這個資源裡的內嵌元素的一方）。
 * - **主張**（17 §9.3〔共識：D563〕）：和性質一樣是終點，依賴條件讀的名詞、定義和 Lifecycle，`happens` 的操作，`for` 和 `with` 的名詞；讀到的名詞（遞移）改了 `per`、`initial`、
 *   `outside` 時也受影響。這三個欄位不是名詞的值，不會讓別的引用方遞移受影響。沒有直接讀到、但是走狀態時會影響它的（17 §6「哪些算相關」：操作和錨在上面的 Rule、名詞、Lifecycle）
 *   relation 是 {@link CLAIM_INDIRECT_RELATION}，標 `indirect`；head 和 base 各算一次，拿掉的也看得到。
 * - **例子列**（W-03f；21 §5「依賴圖」〔推得：D330、D359〕、「以例子列為單位」〔共識：D357〕）：一列依賴它的 Scenario 例子表的欄的來源：輸入欄的名詞、預期欄的
 *   公式、Predicate，以及輸出所在的決策表（決策表的值包括輸出的型別）；`eventPath` 經過有 guard 的條件事件時，那條 condition Rule 的決策表〔推得：D330、D357〕；
 *   這一列給齊了全部輸入的決策表（D380 的不可能的組合的檢查讀它們，〔推得：D330、D357、D380〕）；`eventPath` 的 Lifecycle 和狀態欄的 Lifecycle（列的位置、
 *   guard 的事件和決策表的 Lifecycle 欄都從它們來，〔推得：D330、D357〕）。guard 和「給齊輸入」的表取 base 和 head 的聯集：新建、刪除、拿掉 guard 或改輸入欄的
 *   表都算到。來源的值的語意改變（或沿依賴被波及）時，受影響的是那一列（`unit` 帶列 ID 和它的 Scenario），relation 是 {@link EXAMPLES_DEPENDENCY_RELATION}。
 *   Lifecycle 的值是行為投影的 digest（`lifecycleElementsDigest`，不含 `key` 和用語，D323、D339）加上刪除狀態；只改 `key` 和用語照 D147 只讓持有引用的
 *   Scenario 受影響。
 * - **invariant 錨點**（W-03g1；21 §5〔共識：D383〕）：錨點連到的 Predicate 或它依賴的公式、名詞的值改變時，持有錨點的 Rule（relation
 *   {@link ANCHOR_DEPENDENCY_RELATION}，位置是錨點）和那個錨點範圍內的例子列（D327、D355：落在錨定處的列和依 `demonstrates` 進來的列；relation
 *   {@link EXAMPLES_DEPENDENCY_RELATION}）受影響。新增、修改或拿掉錨點（包括改 `predicate`），或錨點因為 Lifecycle、Predicate 刪除而進出範圍時，改變前後範圍內的列
 *   都受影響：每一列在 head 和 base 的範圍不同就受影響（取聯集）。範圍和一致性檢查同一份判斷（`examples-check.ts` 的 `invariantRowScope`），每個 Scenario 算一次，
 *   每一列只查狀態欄；錨點的識別是 Rule 和錨點的內容（Lifecycle、目標、種類、Predicate），只換順序不算改變。沒有 base 時，給的 Rule（給 Feature 時是它底下的 Rule，和定義的處理一致）的錨點範圍內的列都受影響。
 * - **範例資料**（21 §5〔推得：D330、D333、D467〕）：範例資料以名詞為型別（D333）。名詞的值的語意改變時，以它為型別的範例資料照 D147 直接受影響（`fixture.noun`）；
 *   另外，名詞沿 ref 的 `list`、集合的 `of` 被波及時（目標的型別改了，ref、集合的值跟著變），以它為型別的範例資料也受影響（relation {@link FIXTURE_DEPENDENCY_RELATION}，
 *   位置是 `/noun`），和那個名詞自己的型別改了時一樣。這條只沿 ref、`set.of` 走（`definedBy` 不改變名詞的型別），一路遞移。讀那個名詞的例子列照上面「例子列」的規則受影響。
 * - **作者撰寫的性質**（W-03g2；21 §2「作者撰寫的性質的引用」、§5「依賴圖」〔推得：D330、D359、D361〕）：性質是終點，沒有東西依賴它。性質的 `assume`、`holds`、
 *   `followUp` 引用的名詞、公式、Predicate（{@link propertyDependencies}，引用的算法和定義相同）值的語意改變，或沿依賴被波及時，持有性質的 Rule 受影響
 *   （relation {@link EXPRESSION_DEPENDENCY_RELATION}，位置是那個性質）：性質的檢查結果（證明、抽樣、反例）可能跟著變。
 * - **錨點的 `assume`**（W-03g2；11 §6「抽樣和 `assume`」〔共識：D368〕，〔推得：D330、D368、D383〕）：`assume` 的寫法和性質的 `assume` 相同，引用的名詞、公式、
 *   Predicate 值的語意改變或被波及時，持有錨點的 Rule 受影響（relation {@link ANCHOR_DEPENDENCY_RELATION}，位置是錨點），和錨點的 Predicate 被波及時一樣。
 *   `assume` 只決定抽樣的樣本，例子列的檢查不讀它，所以範圍內的例子列不因為 `assume` 的依賴受影響。只看算進來的錨點（`invariant-anchors.ts`），head 和 base 都看。
 * - **Scenario 共用的部分**（21 §5〔推得：D330、D357〕）：Scenario 的 `eventPath`、`demonstrates` 或例子表的欄和 base 不同時，那個 Scenario 的每一列都受影響。
 * - **操作**（D463；21 §5〔共識：D468 (3)〕〔推得：D330、D463〕）：操作依賴 `params` 和結果的 `changes`、`returns`、`choices` 的名詞，錨在操作上的 Rule 依賴操作。操作的值（{@link operationValue}）
 *   是 `params`、每個結果的 ID、`key`、`code`、`kind`、`source`、`changes`、`returns`、`choices`、`events`、`creates` 和刪除狀態（只換沒有意義的順序不算改變，`operation.ts` 的 `withoutListOrder`，D516）；操作的 `key`、`title` 和結果的 `title` 是說明文字，
 *   只照 D147 讓直接引用的一方受影響。操作的值改變或沿名詞被波及時，錨在它上面的 Rule 受影響（relation {@link ANCHOR_DEPENDENCY_RELATION}，位置是錨點）。
 * - **受測的操作**（D464 (1)；21 §5〔推得：D330、D357、D463、D464〕）：帶例子表的 Scenario 的 `when` 指到操作時，列另外依賴那個操作（它的值）、錨在它上面的
 *   Rule 在這個操作上的錨點連到的 Predicate、condition／permission Rule 的決策表和 `effect` 的 `set` 引用的名詞、定義（{@link exampleRowDependencies}，結果的合成、
 *   after 和錨在操作上的 invariant 都讀它們）。錨點和 `effect` 本身不是依賴圖的節點：錨在這個操作上的 Rule 是被改的資源（或給的 Feature 底下的），而且它在這個操作上的
 *   部分（錨點、`expression.effects`、決策表）和 base 不同時，測這個操作的每一列都受影響；沒有 base 時，測錨在給的 Rule 上的操作的列都受影響。
 * - **結論衝突的比對**（D464 (2)、D495；21 §5〔推得：D330、D357、D464、D493 (2)、D494、D495〕）：錨在一個操作上的 condition、permission Rule 和它們的決策表、這個操作的
 *   結果觸發或建立的 Lifecycle（前提照它的可達快照判斷換成哪個結果）、這些表（遞移）的 Lifecycle 欄讀的 Lifecycle，或同一個結果上的 `effect`、`choice` Rule 改了（或它們讀的 Predicate、決策表、`effect` 引用的值被波及），
 *   錨在同一個操作、同一個結果上的 invariant 和 `effect` 的 Rule 受影響（{@link conclusionDependents}）。
 * - **效果**（D463）：效果的 `set` 引用的名詞、公式、Predicate 值的語意改變或被波及時，持有效果的 Rule 受影響（relation {@link EXPRESSION_DEPENDENCY_RELATION}，位置是那一筆效果），
 *   和性質相同。
 * - 值的語意改變的定義往依賴它的定義遞移，每個被波及的定義所在的 Rule 都受影響（`relation` 是 {@link EXPRESSION_DEPENDENCY_RELATION}，
 *   `path` 是被波及的定義在 Rule 裡的位置）。沒有 base 時（`get_impact(refs)`：改之前先查）把給的資源裡的定義全部當成值的語意改變；給的是 Scenario 時列出它的每一列（24 §1〔共識：D404〕）。
 */

export const EXPRESSION_DEPENDENCY_RELATION = 'expression.dependency'
/** 決策表沿依賴受影響（W-03e）。 */
export const DECISION_TABLE_DEPENDENCY_RELATION = 'decisionTable.dependency'
/** 例子列沿依賴受影響（W-03f，D357）。 */
export const EXAMPLES_DEPENDENCY_RELATION = 'examples.dependency'
/** 持有 invariant 錨點的 Rule 沿錨點的 Predicate（W-03g1，D383）或 `assume` 的引用（W-03g2，D368）受影響。 */
export const ANCHOR_DEPENDENCY_RELATION = 'anchors.dependency'
/** 範例資料的名詞沿 ref、`set.of` 被波及（D330、D333、D467）。 */
export const FIXTURE_DEPENDENCY_RELATION = 'fixture.dependency'

/** 主張走狀態時會影響它、但沒有直接讀到的（17 §9.3〔共識：D563〕）。 */
export const CLAIM_INDIRECT_RELATION = 'claim.indirect'

export type ExpressionDependent = Readonly<{ affected: string; file: string; path: string; changed: string; relation: string; indirect?: true; unit?: Readonly<{ id: string; kind: string; holder: string }> }>

function sha256(value: unknown): string {
	return createHash('sha256').update(canonicalJsonStringify(value ?? null)).digest('hex')
}

/**
 * 名詞型別裡和值無關的部分拿掉：元素的 `title` 是說明文字（D147）。欄位的 `key` 和 enum 的 `value` 是型別的一部分（資料形狀和傳輸值，
 * 範例資料和由名詞產生的 JSON Schema 用它們，D358），改了算值的改變（11 §2〔推得：D147、D330、D358〕）。
 */
function typeValue(type: unknown): unknown {
	if (Array.isArray(type)) return type.map(typeValue)
	if (!isRecord(type)) return type
	const copy: Record<string, unknown> = {}
	for (const [key, item] of Object.entries(type)) {
		if (key === 'title') continue
		// `loosen` 是一組欄位，順序不影響型別。
		copy[key] = key === 'loosen' && Array.isArray(item) ? item.map(path => JSON.stringify(path)).sort() : typeValue(item)
	}
	return copy
}

/** 一個名詞或定義的「值」的 digest（見檔頭）；不存在時是 undefined。 */
export function valueDigest(world: ExpressionWorld, id: string): string | undefined {
	const noun = world.noun(id)
	if (noun) return sha256({ kind: 'noun', deleted: noun.deleted, type: typeValue(noun.data.type), ...(noun.data.definedBy === undefined ? {} : { definedBy: noun.data.definedBy }) })
	const table = world.decisionTable(id)
	if (table) return sha256({ kind: 'decisionTable', deleted: table.deleted, value: tableValue(table.table) })
	const definition = world.definition(id)
	if (!definition) return undefined
	const element = definition.element
	return sha256(element.formula
		? { kind: 'formula', deleted: definition.deleted, type: typeValue(element.formula.type), expression: element.formula.expression }
		: { kind: 'predicate', deleted: definition.deleted, predicate: element.predicate?.predicate })
}

const operationIndexes = new WeakMap<DerivedIndex, ReadonlyMap<string, DerivedIndex['resources'][number]>>()

/** 索引裡的操作，依 ID（每份索引建一次）。 */
function operationsOf(index: DerivedIndex): ReadonlyMap<string, DerivedIndex['resources'][number]> {
	let found = operationIndexes.get(index)
	if (!found) operationIndexes.set(index, found = new Map(index.resources.filter(item => item.kind === 'operation').map(item => [item.id, item])))
	return found
}

/** 一個操作的「值」的 digest（見檔頭「操作」）；索引裡沒有這個操作時是 undefined。 */
export function operationValue(index: DerivedIndex, id: string): string | undefined {
	const resource = operationsOf(index).get(id)
	if (!resource) return undefined
	const data = withoutListOrder(resource.data) as JsonObject
	return sha256({
		kind: 'operation',
		deleted: resource.deleted,
		params: data.params,
		outcomes: operationOutcomes(data).map(outcome => ({ id: outcome.id, key: outcome.key, code: outcome.code, kind: outcome.kind, source: outcome.source, changes: outcome.changes, returns: outcome.returns, choices: outcome.choices, events: outcome.events, creates: outcome.creates, whenExists: outcome.whenExists })),
	})
}

/** 操作直接依賴的名詞：`params` 和結果的 `changes`、`returns`、`choices`（見檔頭「操作」）。 */
export function operationDependencies(data: JsonObject): readonly string[] {
	return [...operationNouns(data)].sort()
}

/** 決策表裡決定結果的部分（見檔頭）：拿掉 `key`、`title`、理由；輸出型別拿掉元素的 `title`。 */
function tableValue(table: JsonObject): unknown {
	const strip = (value: unknown, fields: readonly string[]): unknown => isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([field]) => !fields.includes(field))) : value
	return {
		inputs: table.inputs,
		outputs: Array.isArray(table.outputs) ? table.outputs.map(output => isRecord(output) ? { id: output.id, type: typeValue(output.type) } : output) : table.outputs,
		hitPolicy: table.hitPolicy,
		deny: table.deny,
		rules: Array.isArray(table.rules) ? table.rules.map(rule => strip(rule, ['key', 'title', 'why'])) : table.rules,
		infeasible: Array.isArray(table.infeasible) ? table.infeasible.map(item => strip(item, ['why'])) : table.infeasible,
		guards: table.guards,
	}
}

/** 一張決策表直接依賴的名詞和定義：欄的來源和輸出的 `{ noun }`；`{ output }` 欄算到輸出所在的決策表（見檔頭的依賴圖）。 */
export function tableDependencies(world: ExpressionWorld, table: JsonObject): readonly string[] {
	return [...new Set(decisionTableReferences(table).filter(reference => reference.kind !== 'lifecycle').map(reference => reference.kind === 'output' ? worldOutputs(world).get(reference.target)?.table.id ?? reference.target : reference.target))].sort()
}

/** 一個名詞直接依賴的名詞和定義（D468，見檔頭「建模擴充的邊」）：`definedBy` 指到的公式、Predicate 或輸出所在的決策表，`set` 的 `of`，ref 的 `list`（D467）。 */
export function nounDependencies(world: ExpressionWorld, nounId: string): readonly string[] {
	const noun = world.noun(nounId)
	if (!noun) return []
	const found = new Set<string>()
	// ref 指到的 list 名詞（D467 (2)、D468 (3)）的識別欄位決定 ref 的值；欄位沿用的名詞（`{ noun }`，D498 (3)）就是那個欄位的型別。
	for (const reference of typeReferences(noun.data.type)) found.add(reference.target)
	const definedBy = definedByOf(noun.data)
	if (definedBy) found.add(definedBy.kind === 'output' ? worldOutputs(world).get(definedBy.target)?.table.id ?? definedBy.target : definedBy.target)
	found.delete(nounId)
	return [...found].sort()
}

/** 依賴圖上一個節點（名詞、公式、Predicate、決策表）直接依賴的節點；其他 ID 是空的。 */
export function valueDependencies(world: ExpressionWorld, id: string): readonly string[] {
	if (world.noun(id)) return nounDependencies(world, id)
	const definition = world.definition(id)
	if (definition) return directDependencies(world, definition)
	const table = world.decisionTable(id)
	return table ? tableDependencies(world, table.table) : []
}

/** 一個定義直接依賴的名詞和定義（見檔頭的依賴圖）。 */
export function directDependencies(world: ExpressionWorld, definition: WorldDefinition): readonly string[] {
	const references: ExpressionReference[] = []
	const context = { definition: definition.id, references }
	if (definition.element.formula) {
		// 公式沿用的名詞，和直接寫的 `record` 的欄位沿用的（D498 (3)）。
		references.push(...formulaTypeReferences(definition.element.formula.type, '', definition.id))
		walkNode(definition.element.formula.expression, '', context)
	}
	else walkPredicate(definition.element.predicate?.predicate, '', context)
	// 公式直接寫的型別裡，集合的 `of` 和清單的 ref 指到的名詞（D466、D508）：對方的型別改了，公式的值域跟著變，和名詞的型別相同。
	const typed = typeReferences(definition.element.formula?.type).map(reference => reference.target)
	return [...new Set([...referencedValues(world, references, definition.id), ...typed])].sort()
}

/** 一組運算式的引用指到的名詞和定義（見檔頭的依賴圖）。`self` 是寫這些引用的定義：自己直接寫的 enum 的值不算依賴。 */
function referencedValues(world: ExpressionWorld, references: readonly ExpressionReference[], self?: string): readonly string[] {
	const found = new Set<string>()
	for (const reference of references) {
		if (reference.kind === 'field') {
			// `record` 名詞裡面的清單的一筆（D508）：逐筆讀的那個名詞另外有一筆引用。
			if (reference.list !== undefined) found.add(reference.list)
		}
		else if (reference.kind === 'enumValue') {
			const holder = world.enumValue(reference.target)?.holder
			// 決策表輸出的 enum 值不是公式能引用的 enum（`expression-compile.ts` 報引用不存在），不算依賴。
			if (holder && holder.kind !== 'decisionTable' && holder.id !== self) found.add(holder.id)
		}
		// 決策表的輸出（D468）：算到輸出所在的決策表。
		else if (reference.kind === 'output') found.add(worldOutputs(world).get(reference.target)?.table.id ?? reference.target)
		else found.add(reference.target)
	}
	return [...found].sort()
}

/** 一個作者撰寫的性質直接依賴的名詞和定義：`assume`、`holds`、`followUp` 裡的引用（見檔頭「作者撰寫的性質」）。 */
export function propertyDependencies(world: ExpressionWorld, property: WorldProperty): readonly string[] {
	const references: ExpressionReference[] = []
	walkProperty(property.element.property, '', { definition: property.id, references })
	return referencedValues(world, references)
}

/** 一條主張直接依賴的東西：條件讀的名詞、定義和 Lifecycle，`happens` 的操作，`for` 和 `with` 的名詞（見檔頭「主張」）。 */
export function claimDependencies(world: ExpressionWorld, claim: RuleClaim): readonly string[] {
	return referencedValues(world, claimReferences(claim))
}

/** 名詞的狀態模型欄位（`per`、`initial`、`outside`）：不是值的語意，只有主張用得到（17 §9.3）。 */
const nounState = (world: ExpressionWorld | undefined, id: string): string | undefined => {
	const data = world?.noun(id)?.data
	return data && canonicalJsonStringify({ per: data.per ?? null, initial: Object.hasOwn(data, 'initial') ? { value: data.initial } : null, outside: data.outside ?? null } as JsonObject)
}

/** 主張讀到的名詞（遞移）裡，狀態模型的欄位改了的那一個。 */
function changedState(head: ExpressionWorld, base: ExpressionWorld | undefined, sources: ReadonlySet<string>, dependency: string): string | undefined {
	const start = head.noun(dependency) ? { kind: 'noun' as const, id: dependency } : head.definition(dependency) ? { kind: 'definition' as const, id: dependency } : head.decisionTable(dependency) ? { kind: 'table' as const, id: dependency } : undefined
	return start && [...nounsReadBy(head, start) ?? []].sort().find(id => sources.has(id) && nounState(head, id) !== nounState(base, id))
}

/** 一筆算進來的 invariant 錨點的 `assume` 直接依賴的名詞和定義（見檔頭「錨點的 `assume`」）；沒有寫 `assume` 時是空的。 */
export function anchorAssumeDependencies(world: ExpressionWorld, anchor: InvariantAnchor): readonly string[] {
	const rule = world.rule(anchor.rule)
	const stored = rule ? anchorsOf(rule.data)[anchor.index] : undefined
	if (stored?.assume === undefined) return []
	return referencedValues(world, storedPredicateReferences(stored.assume, '', anchor.predicate))
}

/** 這些資源裡值的語意改變的名詞和定義（見檔頭）：ID → 造成它的資源。 */
function changedValues(head: ExpressionWorld, base: ExpressionWorld | undefined, sources: ReadonlySet<string>): Map<string, string> {
	const seeds = new Map<string, string>()
	const consider = (id: string, source: string) => {
		if (seeds.has(id)) return
		if (!base || valueDigest(head, id) !== valueDigest(base, id)) seeds.set(id, source)
	}
	for (const source of sources) {
		if (head.noun(source) || base?.noun(source)) consider(source, source)
		for (const world of base ? [head, base] : [head]) {
			for (const definition of world.definitionsOf(source)) consider(definition.id, source)
			const table = world.decisionTableOf(source)
			if (table) consider(table.id, source)
			// Feature 軟刪除或復原：它底下 Rule 的公式、Predicate 和決策表實際的刪除狀態改變（11 §2〔推得：D58、D321〕）。
			for (const rule of world.rules()) {
				if (rule.data[RULE_PARENT_FIELD] !== source) continue
				for (const definition of world.definitionsOf(rule.id)) consider(definition.id, source)
				const held = world.decisionTableOf(rule.id)
				if (held) consider(held.id, source)
			}
		}
	}
	return seeds
}

/**
 * 遞移的 Impact（見檔頭）：`sources` 是改過的資源（或 `refs` 給的資源）。回傳被波及的定義所在的 Rule（每個被波及的定義一筆）。
 */
export function expressionDependents(head: DerivedIndex, base: DerivedIndex | undefined, sources: ReadonlySet<string>): readonly ExpressionDependent[] {
	const headWorld = indexWorld(head)
	const baseWorld = base ? indexWorld(base) : undefined
	const seeds = changedValues(headWorld, baseWorld, sources)
	// Lifecycle 的值的語意改變（見檔頭「例子列」）：只有例子列依賴它，不往定義遞移。
	for (const source of sources) {
		const now = lifecycleValue(head, source)
		const before = base ? lifecycleValue(base, source) : undefined
		if (now === undefined && before === undefined) continue
		if (!base || now !== before) seeds.set(source, source)
	}
	// 操作的值的語意改變（見檔頭「操作」）。
	for (const source of sources) {
		const now = operationValue(head, source)
		const before = base ? operationValue(base, source) : undefined
		if (now === undefined && before === undefined) continue
		if (!base || now !== before) seeds.set(source, source)
	}
	// 給的 Feature 底下的 Rule 也算給的（和 `changedValues` 把 Feature 底下 Rule 的定義都當成改了一致）：Rule → 給的資源（Rule 本身或它的 Feature）。
	const ruleSources = new Map<string, string>()
	for (const world of baseWorld ? [headWorld, baseWorld] : [headWorld]) {
		for (const rule of world.rules()) {
			const parent = rule.data[RULE_PARENT_FIELD]
			if (sources.has(rule.id)) ruleSources.set(rule.id, rule.id)
			else if (typeof parent === 'string' && sources.has(parent) && !ruleSources.has(rule.id)) ruleSources.set(rule.id, parent)
		}
	}
	// 沒有值的語意改變時，只剩錨點本身的改變（D383：新增、修改或拿掉錨點）和 Scenario 共用的部分（`eventPath`、`demonstrates`、欄）會讓列受影響；都沒有時什麼都不用算。
	// 錨在操作上的 Rule（D464）：它的錨點、`effect` 改了，測那個操作的列受影響（見檔頭「受測的操作」）。
	const operationAnchored = (world: ExpressionWorld | undefined, rule: string) => world !== undefined && anchorsOf(world.rule(rule)?.data ?? {}).some(isOperationAnchor)
	const anchorsChanged = [...ruleSources.keys()].some(rule => indexInvariantAnchors(head).ofRule(rule).length > 0 || (base !== undefined && indexInvariantAnchors(base).ofRule(rule).length > 0) || operationAnchored(headWorld, rule) || operationAnchored(baseWorld, rule))
	// 給的 Scenario：有 base 時看共用的部分有沒有改，沒有 base 時每一列都列（D404），兩種都要往下算。
	const scenarioChanged = head.resources.some(resource => resource.kind === 'scenario' && sources.has(resource.id))
	const claims = headWorld.rules().flatMap(rule => ruleClaims(rule.data.expression).map(claim => ({ rule, claim })))
	if (seeds.size === 0 && !anchorsChanged && !scenarioChanged && claims.length === 0) return []
	const dependents = new Map<string, string[]>()
	for (const definition of headWorld.definitions()) {
		for (const dependency of directDependencies(headWorld, definition)) dependents.set(dependency, [...(dependents.get(dependency) ?? []), definition.id])
	}
	for (const table of headWorld.decisionTables()) {
		for (const dependency of tableDependencies(headWorld, table.table)) dependents.set(dependency, [...(dependents.get(dependency) ?? []), table.id])
	}
	for (const noun of headWorld.nouns()) {
		for (const dependency of nounDependencies(headWorld, noun.id)) dependents.set(dependency, [...(dependents.get(dependency) ?? []), noun.id])
	}
	for (const resource of head.resources) {
		if (resource.kind !== 'operation') continue
		for (const dependency of operationDependencies(resource.data)) dependents.set(dependency, [...(dependents.get(dependency) ?? []), resource.id])
	}
	const reached = new Map<string, string>()
	const queue = [...seeds.entries()]
	const changedBy = (id: string) => seeds.get(id) ?? reached.get(id)
	const rows = (): readonly ExpressionDependent[] => exampleRowDependents(head, headWorld, baseWorld, changedBy, { head: indexInvariantAnchors(head), headLifecycles: indexExampleLifecycles(head), ...(base ? { base: indexInvariantAnchors(base), baseLifecycles: indexExampleLifecycles(base), baseIndex: base } : {}), sources, ruleSources })
	while (queue.length > 0) {
		const [id, source] = queue.shift()!
		for (const dependent of dependents.get(id) ?? []) {
			if (reached.has(dependent) || seeds.has(dependent)) continue
			reached.set(dependent, source)
			queue.push([dependent, source])
		}
	}
	const indirectChange = claimIndirectChanges(head, headWorld, base, baseWorld, changedBy, ruleSources, sources)
	const result: ExpressionDependent[] = [...rows()]
	// 持有錨點的 Rule（D383）：Predicate 或它的依賴值的語意改變；`assume` 引用的名詞、定義也算（D368，見檔頭）。head 和 base 的錨點都看（Predicate 刪除時錨點不在 head 的範圍裡）。
	const seenAnchors = new Set<string>()
	const anchorSides: (readonly [InvariantAnchorIndex, ExpressionWorld])[] = [[indexInvariantAnchors(head), headWorld]]
	if (base && baseWorld) anchorSides.push([indexInvariantAnchors(base), baseWorld])
	for (const [anchors, world] of anchorSides) {
		for (const anchor of anchors.all()) {
			const source = changedBy(anchor.predicate) ?? anchorAssumeDependencies(world, anchor).map(changedBy).find(item => item !== undefined)
			const file = headWorld.rule(anchor.rule)?.file ?? world.rule(anchor.rule)?.file
			if (source === undefined || !file || seenAnchors.has(anchor.key)) continue
			seenAnchors.add(anchor.key)
			result.push({ affected: anchor.rule, file, path: `/anchors/${anchor.index}`, changed: source, relation: ANCHOR_DEPENDENCY_RELATION })
		}
	}
	// 持有性質的 Rule（見檔頭「作者撰寫的性質」）：性質是終點，只看 head（base 才有的性質表示那條 Rule 自己改了）。
	for (const rule of headWorld.rules()) {
		for (const property of headWorld.propertiesOf(rule.id)) {
			const source = propertyDependencies(headWorld, property).map(changedBy).find(item => item !== undefined)
			if (source === undefined || !property.file) continue
			result.push({ affected: property.rule, file: property.file, path: property.element.path, changed: source, relation: EXPRESSION_DEPENDENCY_RELATION })
		}
	}
	// 持有主張的 Rule（見檔頭「主張」）：主張是終點，只看 head。
	for (const { rule, claim } of claims) {
		const source = claimDependencies(headWorld, claim).map(id => changedBy(id) ?? changedState(headWorld, baseWorld, sources, id)).find(item => item !== undefined)
		if (source !== undefined && rule.file) result.push({ affected: rule.id, file: rule.file, path: claim.path, changed: source, relation: EXPRESSION_DEPENDENCY_RELATION })
		else if (rule.file) {
			const through = indirectChange(rule.id, claim)
			if (through !== undefined && through !== rule.id) result.push({ affected: rule.id, file: rule.file, path: claim.path, changed: through, relation: CLAIM_INDIRECT_RELATION, indirect: true })
		}
	}
	// 錨在操作上的 Rule（見檔頭「操作」）：操作的值改變或被波及。
	for (const [operation, anchored] of operationAnchoredNodes(head)) {
		const source = changedBy(operation)
		if (source === undefined) continue
		const seen = new Set<string>()
		for (const entry of anchored) {
			if (seen.has(`${entry.nodeId}\u0000${entry.path}`)) continue
			seen.add(`${entry.nodeId}\u0000${entry.path}`)
			result.push({ affected: entry.nodeId, file: entry.file, path: entry.path, changed: source, relation: ANCHOR_DEPENDENCY_RELATION })
		}
	}
	// 錨在名詞的形狀上的 Rule：名詞或它沿用的名詞的值的語意改變。
	for (const rule of headWorld.rules()) {
		if (!rule.file) continue
		for (const [position, anchor] of anchorsOf(rule.data).entries()) {
			const source = isNounAnchor(anchor) ? changedBy(anchor.nounId) : undefined
			if (source !== undefined) result.push({ affected: rule.id, file: rule.file, path: `/anchors/${position}`, changed: source, relation: ANCHOR_DEPENDENCY_RELATION })
		}
	}
	result.push(...conclusionDependents(head, headWorld, baseWorld, changedBy, ruleSources))
	// 持有效果的 Rule（見檔頭「效果」）：效果是終點，只看 head。
	for (const rule of headWorld.rules()) {
		if (!rule.file) continue
		for (const effect of ruleEffects(rule.data.expression)) {
			const source = referencedValues(headWorld, effectReferences(effect)).map(changedBy).find(item => item !== undefined)
			if (source !== undefined) result.push({ affected: rule.id, file: rule.file, path: effect.path, changed: source, relation: EXPRESSION_DEPENDENCY_RELATION })
		}
	}
	result.push(...fixtureDependents(head, headWorld, baseWorld, seeds))
	for (const [id, source] of reached) {
		const table = headWorld.decisionTable(id)
		if (table) {
			if (table.file) result.push({ affected: table.rule, file: table.file, path: '/decisionTable', changed: source, relation: DECISION_TABLE_DEPENDENCY_RELATION })
			continue
		}
		const definition = headWorld.definition(id)
		if (!definition?.file) continue
		result.push({ affected: definition.rule, file: definition.file, path: definition.element.path, changed: source, relation: EXPRESSION_DEPENDENCY_RELATION })
	}
	return result
}

/**
 * 範例資料沿 ref、`set.of`、欄位沿用的名詞受影響（見檔頭「範例資料」）：從值的語意改變的名詞出發，沿「持有 ref、集合或沿用它的欄位的名詞 → 它指到的名詞」的反向走，走到的名詞（不含出發的名詞，
 * 它們的範例資料照 D147 直接受影響）的範例資料。
 */
function fixtureDependents(head: DerivedIndex, world: ExpressionWorld, base: ExpressionWorld | undefined, seeds: ReadonlyMap<string, string>): readonly ExpressionDependent[] {
	const holders = new Map<string, string[]>()
	for (const noun of world.nouns()) {
		for (const reference of typeReferences(noun.data.type)) {
			if (reference.target !== noun.id) holders.set(reference.target, [...(holders.get(reference.target) ?? []), noun.id])
		}
	}
	const reached = new Map<string, string>()
	const queue = [...seeds].filter(([id]) => world.noun(id) || base?.noun(id))
	while (queue.length > 0) {
		const [id, source] = queue.shift()!
		for (const holder of holders.get(id) ?? []) {
			if (reached.has(holder) || seeds.has(holder)) continue
			reached.set(holder, source)
			queue.push([holder, source])
		}
	}
	if (reached.size === 0) return []
	const result: ExpressionDependent[] = []
	for (const resource of head.resources) {
		const noun = resource.kind === FIXTURE_RESOURCE_KIND ? resource.data[FIXTURE_NOUN_FIELD] : undefined
		const source = typeof noun === 'string' ? reached.get(noun) : undefined
		if (source !== undefined) result.push({ affected: resource.id, file: resource.file, path: `/${FIXTURE_NOUN_FIELD}`, changed: source, relation: FIXTURE_DEPENDENCY_RELATION })
	}
	return result
}

/** Lifecycle 資源的值（見檔頭「例子列」）：行為投影的 digest 和刪除狀態；不是 Lifecycle 時是 undefined。 */
function lifecycleValue(index: DerivedIndex, id: string): string | undefined {
	const resource = index.resources.find(item => item.id === id)
	if (resource?.kind !== LIFECYCLE_RESOURCE_KIND) return undefined
	return `${resource.deleted ? 'deleted' : 'live'}:${lifecycleElementsDigest(resource.data)}`
}

/**
 * 一列直接依賴的名詞、定義、決策表和 Lifecycle（見檔頭「例子列」）。一致性檢查讀到的都要在這裡：Impact 不能比一致性檢查的依賴小〔推得：D330、D357〕。
 * `eventPath` 經過有 guard 的條件事件時，那條 condition Rule 的決策表（判斷決策有沒有產生事件）；這一列給齊了全部輸入的決策表（D380，
 * `exampleInputTables`）；`eventPath` 和狀態欄的 Lifecycle。`worlds` 是 head（第一個，解析輸出用）和 base，取聯集（guard 拿掉、表刪除或新建都算到）。
 * 建模擴充第 6 步（D463 (3)(4)、D493）：受測的操作觸發事件、`creates` 的 Lifecycle（事件可不可用、操作後的快照）；`eventPath` 經過由操作觸發的事件時，觸發它的操作和
 * 錨在上面的 Predicate、決策表（推出的 guard）。
 */
export function exampleRowDependencies(examples: StoredExamples, worlds: readonly [ExpressionWorld, ...ExpressionWorld[]], eventPath?: EventPath, operation?: string): readonly string[] {
	const world = worlds[0]
	const found = new Set<string>()
	if (eventPath) found.add(eventPath.lifecycleId)
	for (const each of worlds) {
		if (eventPath) for (const step of guardsOnPath(eventPath.lifecycleId, eventPath.events, each)) found.add(step.table.id)
		// 路徑上由操作觸發的事件（D463 (4)）：觸發它的操作和推出的 guard 讀的 Predicate、決策表。
		if (eventPath) {
			const triggers = lifecycleTriggers(each, eventPath.lifecycleId)
			for (const trigger of new Set(eventPath.events.flatMap(event => (triggers.get(event) ?? []).map(item => item.operation)))) {
				found.add(trigger)
				const dependencies = operationTestDependencies(each, trigger)
				for (const id of [...dependencies.predicates, ...dependencies.tables]) found.add(id)
			}
		}
		for (const table of exampleInputTables(examples, each, eventPath, operation)) found.add(table.id)
		// 受測的操作（見檔頭）：操作本身、錨點的 Predicate、決策表和 `effect` 引用的值。
		if (operation === undefined) continue
		found.add(operation)
		// 受測的操作觸發事件、`creates` 的 Lifecycle（D493）。
		for (const outcome of each.operation(operation)?.outcomes ?? []) {
			for (const event of outcome.events ?? []) found.add(event.lifecycleId)
			if (outcome.creates !== undefined) found.add(outcome.creates)
		}
		const dependencies = operationTestDependencies(each, operation)
		for (const id of [...dependencies.predicates, ...dependencies.tables]) found.add(id)
		for (const effect of dependencies.effects) for (const id of referencedValues(each, effectReferences(effect))) found.add(id)
	}
	for (const column of [...examples.inputs, ...examples.expects]) {
		const kind = exampleColumnKind(column.source)
		const target = exampleColumnTarget(column.source)
		// 結果欄（D464）的值是受測的操作的結果，上面已經算到操作。
		if (kind === 'outcome') continue
		if (kind === 'lifecycle') {
			found.add(target)
			continue
		}
		if (kind === 'output') {
			const output = worldOutputs(world).get(target)
			if (output) found.add(output.table.id)
		}
		else found.add(target)
	}
	return [...found].sort()
}

/** 例子列在 invariant 錨點的範圍（D383）要看的東西：head 和 base 的錨點與 Lifecycle、被改的資源。 */
type AnchorScopes = Readonly<{ head: InvariantAnchorIndex; headLifecycles: ReturnType<typeof indexExampleLifecycles>; base?: InvariantAnchorIndex; baseLifecycles?: ReturnType<typeof indexExampleLifecycles>; baseIndex?: DerivedIndex; sources: ReadonlySet<string>; ruleSources: ReadonlyMap<string, string> }>

/**
 * Scenario 裡所有列共用、決定列怎麼檢查的部分（〔推得：D327、D330、D354、D355、D357、D383、D490〕，21 §5）：`eventPath`、`demonstrates`（集合）、受測的操作（`when` 的 ref
 * 指到的操作，集合；`isOperation` 看 head 和 base）、例子表的欄（輸入欄、狀態欄和預期欄，依欄 ID 當集合：只換欄的順序不算，D254、D330）。改了這些，每一列的檢查結果都
 * 可能變，所以每一列都受影響；只改標題、不改受測的操作的步驟文字或列本身不在這裡（列本身由 diff 以列為單位比對，D357）。
 */
function sharedExamplePart(data: JsonObject, isOperation: OperationLookup): string {
	const examples = data[EXAMPLES_FIELD]
	const demonstrates = Array.isArray(data.demonstrates) ? [...data.demonstrates].map(String).sort() : []
	const columns = (list: unknown) => Array.isArray(list) ? list.map(column => isRecord(column) ? { id: column.id ?? null, source: column.source ?? null } : column).sort((a, b) => canonicalJsonStringify(a) < canonicalJsonStringify(b) ? -1 : canonicalJsonStringify(a) > canonicalJsonStringify(b) ? 1 : 0) : null
	const operations = [...operationUnderTest(data, isOperation).operations].sort()
	return canonicalJsonStringify({ eventPath: data.eventPath ?? null, demonstrates, operations, inputs: isRecord(examples) ? columns(examples.inputs) : null, expects: isRecord(examples) ? columns(examples.expects) : null })
}

/** 一條 Rule 在一個操作上的部分（見檔頭「受測的操作」）：錨在它上面的錨點、`expression.effects` 和決策表。 */
function operationPart(data: JsonObject | undefined, operation: string): string {
	if (!data) return ''
	const anchors = (Array.isArray(data.anchors) ? data.anchors : []).filter(anchor => isRecord(anchor) && anchor.operationId === operation).map(anchor => canonicalJsonStringify(anchor)).sort()
	const expression = isRecord(data.expression) ? data.expression.effects ?? null : null
	return canonicalJsonStringify({ anchors, effects: expression, table: data.decisionTable ?? null })
}

/** 一條 Rule 在一個操作上的 condition、permission 部分：那些錨點和決策表（結果的合成讀它們，D463 (3)）。 */
function compositionPart(data: JsonObject | undefined, operation: string): string {
	if (!data) return ''
	const anchors = (Array.isArray(data.anchors) ? data.anchors : []).filter(anchor => isRecord(anchor) && anchor.operationId === operation && (anchor.kind === 'condition' || anchor.kind === 'permission')).map(anchor => canonicalJsonStringify(anchor)).sort()
	return canonicalJsonStringify({ anchors, table: anchors.length > 0 ? data.decisionTable ?? null : null })
}

/** 一條 Rule 在一個操作的一個結果上的 `effect` 部分：那些錨點和 `effect`，和 `choice` 錨點（挑的值要符合什麼，證明拿來當前提，D524）。 */
function effectPart(data: JsonObject | undefined, operation: string, outcome: string): string {
	if (!data) return ''
	const on = (kind: string) => (Array.isArray(data.anchors) ? data.anchors : []).filter(anchor => isRecord(anchor) && anchor.operationId === operation && anchor.kind === kind && anchor.outcome === outcome).map(anchor => canonicalJsonStringify(anchor)).sort()
	const anchors = on('effect')
	return canonicalJsonStringify({ anchors, choices: on('choice'), effects: anchors.length > 0 ? ruleEffects(data.expression).filter(effect => effect.outcome === outcome).map(effect => effect.set) : [] })
}

/**
 * 這些名詞、定義和決策表讀到的決策表（遞移）的 Lifecycle 欄讀哪些 Lifecycle（11 §7.4「結論衝突的比對」：表的狀態欄只取可達的狀態）。依賴圖不記表的 Lifecycle 欄（{@link tableDependencies}），
 * 公式和 Predicate 的 `{ state, in }` 才記，所以另外找。
 */
function tableLifecycles(world: ExpressionWorld, roots: readonly string[]): readonly string[] {
	const found = new Set<string>()
	const seen = new Set<string>()
	const queue = [...roots]
	while (queue.length > 0) {
		const id = queue.pop()!
		if (seen.has(id)) continue
		seen.add(id)
		const table = world.decisionTable(id)
		if (table) for (const reference of decisionTableReferences(table.table)) if (reference.kind === 'lifecycle') found.add(reference.target)
		queue.push(...valueDependencies(world, id))
	}
	return [...found].sort()
}

/**
 * 結論衝突的比對（D464 (2)、D495，`operation-conclusions.ts`；21 §5〔推得：D330、D357、D464、D495〕）：錨在一個操作上的 condition、permission Rule 和它們的決策表
 * （結果的合成），或同一個結果上的 `effect`、`choice` Rule 改了（有 base 時那個部分和 base 不同，沒有 base 時是給的 Rule；部分讀到的 Predicate、決策表和 `effect` 引用的值被波及
 * 也算），錨在同一個操作、同一個結果上的 invariant 和 `effect` 的 Rule 受影響（relation {@link ANCHOR_DEPENDENCY_RELATION}，位置是錨點）。合成改了時這個操作的每個結果都算。
 * 被改的 Rule 自己不列。
 */
function conclusionDependents(head: DerivedIndex, world: ExpressionWorld, base: ExpressionWorld | undefined, changedBy: (id: string) => string | undefined, ruleSources: ReadonlyMap<string, string>): readonly ExpressionDependent[] {
	const result: ExpressionDependent[] = []
	for (const [operation, anchored] of operationAnchoredNodes(head)) {
		const targets = anchored.filter(entry => !entry.deleted && (entry.anchor.kind === 'invariant' || entry.anchor.kind === 'effect') && entry.anchor.outcome !== undefined)
		if (targets.length === 0) continue
		const entries = [...operationAnchoredRules(world, operation), ...(base ? operationAnchoredRules(base, operation) : [])]
		const rules = [...new Set(entries.map(entry => entry.rule))].sort()
		const changedRule = (part: (data: JsonObject | undefined) => string): string | undefined => {
			for (const rule of rules) {
				const source = ruleSources.get(rule)
				if (source === undefined) continue
				if (!base || world.ruleDeleted(rule) !== base.ruleDeleted(rule) || part(world.rule(rule)?.data) !== part(base.rule(rule)?.data)) return source
			}
			return undefined
		}
		const dependencies = operationTestDependencies(world, operation)
		// 結果觸發、建立的 Lifecycle（head 和 base 的操作都看）：前提照它們的可達快照判斷事件可不可用、換成哪個結果（D493 (2)、D494）。
		const triggered = [world, ...(base ? [base] : [])].flatMap(side => (side.operation(operation)?.outcomes ?? []).flatMap(outcome => [...(outcome.events ?? []).map(event => event.lifecycleId), ...(outcome.creates === undefined ? [] : [outcome.creates])]))
		const composed = [...dependencies.tables, ...entries.flatMap(entry => entry.anchors.filter(anchor => (anchor.kind === 'condition' || anchor.kind === 'permission') && anchor.predicate !== undefined).map(anchor => anchor.predicate!))]
		const composition = changedRule(data => compositionPart(data, operation)) ?? [...composed, ...triggered, ...tableLifecycles(world, composed)].map(changedBy).find(item => item !== undefined)
		const byOutcome = new Map<string, string | undefined>()
		const effectChange = (outcome: string): string | undefined => {
			if (!byOutcome.has(outcome)) {
				const effects = dependencies.effects.filter(effect => effect.outcome === outcome)
				const chosen = choiceRules(world, operation, outcome).map(rule => rule.predicate)
				byOutcome.set(outcome, changedRule(data => effectPart(data, operation, outcome)) ?? [...effects.flatMap((effect) => {
					const read = referencedValues(world, effectReferences(effect))
					return [...read, ...tableLifecycles(world, read)]
				}), ...chosen, ...tableLifecycles(world, chosen)].map(changedBy).find(item => item !== undefined))
			}
			return byOutcome.get(outcome)
		}
		const seen = new Set<string>()
		for (const entry of targets) {
			const source = composition ?? effectChange(entry.anchor.outcome!) ?? (entry.anchor.predicate === undefined ? undefined : tableLifecycles(world, [entry.anchor.predicate]).map(changedBy).find(item => item !== undefined))
			if (source === undefined || source === entry.nodeId || seen.has(`${entry.nodeId}\u0000${entry.path}`)) continue
			seen.add(`${entry.nodeId}\u0000${entry.path}`)
			result.push({ affected: entry.nodeId, file: entry.file, path: entry.path, changed: source, relation: ANCHOR_DEPENDENCY_RELATION })
		}
	}
	return result
}

/**
 * 一條主張走狀態時會影響它、但沒有直接讀到的東西裡改了的那一個（見檔頭「主張」）：相關的名詞（值或狀態模型的欄位）、Lifecycle（行為、`per` 或錨在它上面的 Rule），操作和錨在它上面的 Rule、它們讀的定義。
 */
function claimIndirectChanges(head: DerivedIndex, world: ExpressionWorld, base: DerivedIndex | undefined, baseWorld: ExpressionWorld | undefined, changedBy: (id: string) => string | undefined, ruleSources: ReadonlyMap<string, string>, sources: ReadonlySet<string>): (rule: string, claim: RuleClaim) => string | undefined {
	const first = <T>(items: Iterable<T>, of: (item: T) => string | undefined): string | undefined => {
		for (const item of items) {
			const found = of(item)
			if (found !== undefined) return found
		}
		return undefined
	}
	const memo = (compute: (id: string) => string | undefined) => {
		const known = new Map<string, string | undefined>()
		return (id: string) => {
			if (!known.has(id)) known.set(id, compute(id))
			return known.get(id)
		}
	}
	const worlds = baseWorld ? [world, baseWorld] : [world]
	const ruleChange = (rule: string, part: (data: JsonObject | undefined) => string): string | undefined => {
		const source = ruleSources.get(rule)
		return source !== undefined && (!baseWorld || world.ruleDeleted(rule) !== baseWorld.ruleDeleted(rule) || part(world.rule(rule)?.data) !== part(baseWorld.rule(rule)?.data)) ? source : undefined
	}
	const operationChange = memo(id => changedBy(id) ?? first(worlds, (side) => {
		const { rules, predicates, tables, effects } = operationTestDependencies(side, id)
		return first(rules, rule => ruleChange(rule, data => operationPart(data, id))) ?? first([...predicates, ...tables, ...effects.flatMap(effect => referencedValues(side, effectReferences(effect)))], changedBy)
	}))
	const onLifecycle = (data: JsonObject | undefined, id: string) => data ? anchorsOf(data).filter(anchor => !isNounAnchor(anchor) && !isOperationAnchor(anchor) && anchor.lifecycleId === id) : []
	const perOf = (index: DerivedIndex | undefined, id: string) => canonicalJsonStringify((index?.resources.find(item => item.id === id)?.data.per ?? null) as JsonObject)
	const lifecycleChange = memo(id => changedBy(id) ?? (sources.has(id) && base && perOf(head, id) !== perOf(base, id) ? id : undefined) ?? first(worlds, side => first(side.rules(), (rule) => {
		if (onLifecycle(rule.data, id).length === 0) return undefined
		const table = side.decisionTableOf(rule.id)
		return ruleChange(rule.id, data => canonicalJsonStringify({ anchors: onLifecycle(data, id), table: data?.decisionTable ?? null } as unknown as JsonObject)) ?? (table ? changedBy(table.id) : undefined)
	})))
	const nounChange = memo(id => changedBy(id) ?? (sources.has(id) && nounState(world, id) !== nounState(baseWorld, id) ? id : undefined))
	return (rule, claim) => first(worlds, (side) => {
		const own = side === world ? claim : ruleClaims(side.rule(rule)?.data.expression).find(item => item.id === claim.id)
		if (!own) return undefined
		try {
			const relevant = relevantTo(side, own)
			return first(relevant.operations.keys(), operationChange) ?? first([...relevant.nouns.keys(), ...relevant.unplaced], nounChange) ?? first(new Set([...relevant.lifecycles.keys(), ...relevant.subjects.keys()]), id => side.noun(id) ? nounChange(id) : lifecycleChange(id))
		}
		catch {
			// 繞過服務的內容可能錯到走不了；那條主張自己會報。
			return undefined
		}
	})
}

/** 錨點的識別（D383）：Rule 和錨點的內容，不含它在 `anchors` 裡的位置。 */
function anchorIdentity(anchor: InvariantAnchor): string {
	return JSON.stringify([anchor.rule, anchor.lifecycleId, anchor.event ?? null, anchor.state ?? null, anchor.member ?? null, anchor.predicate])
}

/**
 * 例子列的遞移 Impact：`changedBy` 回答一個名詞、定義或決策表是不是值的語意改變（或被波及），是的話回傳造成它的被改資源。Scenario 層級的依賴改變時每一列都受影響；
 * 另外每一列看它在 invariant 錨點的範圍（D383，見檔頭）：範圍裡的錨點的 Predicate 被波及，或 head 和 base 的範圍不同。
 */
function exampleRowDependents(head: DerivedIndex, world: ExpressionWorld, base: ExpressionWorld | undefined, changedBy: (id: string) => string | undefined, scopes: AnchorScopes): readonly ExpressionDependent[] {
	const result: ExpressionDependent[] = []
	/** 受測的操作：錨在它上面、被改的 Rule 在這個操作上的部分和 base 不同（沒有 base 時，給的 Rule 錨在它上面）時，回傳造成的被改資源（見檔頭「受測的操作」）。 */
	const operationChanges = new Map<string, string | undefined>()
	const operationRuleChange = (operation: string): string | undefined => {
		if (operationChanges.has(operation)) return operationChanges.get(operation)
		const rules = new Set([...operationAnchoredRules(world, operation), ...(base ? operationAnchoredRules(base, operation) : [])].map(entry => entry.rule))
		let found: string | undefined
		for (const rule of [...rules].sort()) {
			const source = scopes.ruleSources.get(rule)
			if (source === undefined) continue
			if (!base || world.ruleDeleted(rule) !== base.ruleDeleted(rule) || operationPart(world.rule(rule)?.data, operation) !== operationPart(base.rule(rule)?.data, operation)) {
				found = source
				break
			}
		}
		operationChanges.set(operation, found)
		return found
	}
	const fallback = [...scopes.sources].sort()[0]
	/** 範圍改變時記在哪個被改的資源上：錨點的 Rule、Lifecycle 或 Predicate 所在的 Rule 裡被改的那一個。 */
	const sourceOf = (anchor: InvariantAnchor): string | undefined => [anchor.rule, anchor.lifecycleId, world.definition(anchor.predicate)?.rule].find(id => id !== undefined && scopes.sources.has(id)) ?? scopes.ruleSources.get(anchor.rule) ?? fallback
	for (const resource of head.resources) {
		if (resource.kind !== 'scenario' || !Object.hasOwn(resource.data, EXAMPLES_FIELD)) continue
		const examples = examplesOf(resource.data)
		if (!examples) continue
		const before = scopes.baseIndex && scopes.sources.has(resource.id) ? scopes.baseIndex.resources.find(item => item.kind === 'scenario' && item.id === resource.id) : undefined
		// 沒有 base（改之前先查）而且給的就是這個 Scenario：把它的內容當成改了，每一列都列出來，和給 Rule 時把定義全部當成改了對稱（D404）。
		const given = scopes.baseIndex === undefined && scopes.sources.has(resource.id)
		const isOperation: OperationLookup = id => world.operation(id) ?? base?.operation(id)
		const shared = before !== undefined && sharedExamplePart(before.data, isOperation) !== sharedExamplePart(resource.data, isOperation) ? resource.id : undefined
		const operation = operationUnderTest(resource.data, isOperation).id
		const eventPath = eventPathOf(resource.data)
		// 路徑上由操作觸發的事件（D463 (4)）：觸發它的操作上的 Rule 改了，推出的 guard 可能變。
		const pathOperations = eventPath ? [...new Set((base ? [world, base] : [world]).flatMap(each => { const triggers = lifecycleTriggers(each, eventPath.lifecycleId); return eventPath.events.flatMap(event => (triggers.get(event) ?? []).map(item => item.operation)) }))].sort() : []
		const source = shared ?? exampleRowDependencies(examples, base ? [world, base] : [world], eventPath, operation).map(changedBy).find(item => item !== undefined) ?? (operation === undefined ? undefined : operationRuleChange(operation)) ?? pathOperations.map(operationRuleChange).find(item => item !== undefined)
		const touched = operationLifecycles(base ? [world, base] : [world], operation)
		const headScope = invariantRowScope(resource.data, scopes.headLifecycles, scopes.head, touched)
		const baseScope = scopes.base && scopes.baseLifecycles ? invariantRowScope(resource.data, scopes.baseLifecycles, scopes.base, touched) : undefined
		for (const [index, row] of examples.rows.entries()) {
			let changed = source
			if (changed === undefined) {
				const now = headScope(row).map(entry => entry.anchor)
				const earlier = baseScope?.(row).map(entry => entry.anchor)
				changed = [...now, ...(earlier ?? [])].map(anchor => changedBy(anchor.predicate)).find(item => item !== undefined)
				if (changed === undefined && earlier) {
					const nowIds = new Set(now.map(anchorIdentity))
					const beforeIds = new Set(earlier.map(anchorIdentity))
					const differing = [...now.filter(anchor => !beforeIds.has(anchorIdentity(anchor))), ...earlier.filter(anchor => !nowIds.has(anchorIdentity(anchor)))][0]
					if (differing) changed = sourceOf(differing)
				}
				// 沒有 base（改之前先查）：給的 Rule（或給的 Feature 底下的 Rule）的錨點範圍內的列。
				if (changed === undefined && !earlier) changed = now.map(anchor => scopes.ruleSources.get(anchor.rule)).find(item => item !== undefined)
			}
			// 沒有 base 時給的 Scenario（D404）和依賴、錨點那一邊的原因各列一筆：同時給了 Scenario 和 Rule 時，`via` 兩個都看得到。
			// 有 base 時照舊只列一個原因（共用的部分改了就只列 Scenario）：多列原因會多出要確認的「節點 × 上游」（D302），那是另一件事（handoff §1.3）。
			for (const cause of new Set([given ? resource.id : undefined, changed])) {
				if (cause === undefined) continue
				result.push({ affected: row.id, file: resource.file, path: `/${EXAMPLES_FIELD}/rows/${index}`, changed: cause, relation: EXAMPLES_DEPENDENCY_RELATION, unit: { id: row.id, kind: 'exampleRow', holder: resource.id } })
			}
		}
	}
	return result
}

/** 測試用：一個定義的閉包裡的名詞和定義（和 `getExpressionDependencies` 的遞移依賴比對）。 */
export function transitiveDependencies(world: ExpressionWorld, id: string): readonly string[] {
	const closure = closureOf(world, [id])
	return [...closure.nouns, ...[...closure.definitions].filter(item => item !== id)].sort()
}
