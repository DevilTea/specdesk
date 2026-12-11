import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord, type JsonObject } from '../../domain/validation'
import type { DerivedIndex } from '../derived-index/index'
import { decisionTableReferences } from './decision-table'
import { EXAMPLES_FIELD, examplesOf, exampleColumnKind, exampleColumnTarget, type StoredExamples } from './examples'
import { exampleInputTables, guardsOnPath } from './examples-check'
import { worldOutputs } from './examples-columns'
import { eventPathOf, type EventPath } from './event-path'
import { closureOf } from './expression-compile'
import { walkNode, walkPredicate, type ExpressionReference } from './expression-format'
import type { ExpressionWorld, WorldDefinition } from './expression-world'
import { indexWorld } from './index-contributors'
import { lifecycleElementsDigest } from './lifecycle-elements'
import { LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD } from './schema'

/**
 * 公式和 Predicate 的遞移 Impact（W-03d；21 §5「值的語意改變沿依賴遞移」〔共識：D330〕〔推得：D330、D359〕，D147）。
 *
 * - **依賴圖**：節點是名詞、公式、Predicate、決策表（W-03e）、例子列（W-03f，以列為單位，D357）；公式和 Predicate 的邊是運算式的引用：`noun`、`formula`、
 *   `predicate`、`sum` 的 `list`、公式型別的 `{ noun }`、`{ field }` 所在的 list 名詞、enum 字面值所屬的名詞或公式。這就是編譯後
 *   `getExpressionDependencies` 的直接依賴（測試比對）。決策表的邊是欄的來源（名詞、公式、Predicate）和輸出的 `{ noun }`（設計第三版 §4.2）；
 *   Lifecycle 欄是對 Lifecycle 資源的直接引用，照 D147 已經在 Impact 裡。都從存放的格式算，所以有錯、編譯不過的定義照樣算得出 Impact。整個
 *   Workspace 一張圖，從衍生索引算。
 * - **值的語意改變**（{@link valueDigest}）：名詞的 `type`（包括單位、欄位的 `key`、enum 的 `value`；不含元素的 `title`，那是說明文字）；
 *   公式的 `type` 和運算式；Predicate 的運算式；決策表的欄、輸出的 ID 和型別、hit policy、`deny`、規則（ID、`when`、`then`，順序）、不可能的
 *   組合（ID、`when`）和 guard（不含 `key`、`title`、理由，11 §2〔推得：D147、D330〕、設計第三版 §4.2）；定義出現、消失，或實際的刪除狀態改變（Feature 軟刪除、復原時，它底下 Rule 的定義也算）。只改 `key`、`title`、statement 是說明文字，不在這裡：
 *   那照 D147 只讓直接引用的一方受影響（`impact.ts` 的反向查詢，包括引用這個資源裡的內嵌元素的一方）。
 * - **例子列**（W-03f；21 §5「依賴圖」〔推得：D330、D359〕、「以例子列為單位」〔共識：D357〕）：一列依賴它的 Scenario 例子表的欄的來源：輸入欄的名詞、預期欄的
 *   公式、Predicate，以及輸出所在的決策表（決策表的值包括輸出的型別）；`eventPath` 經過有 guard 的條件事件時，那條 condition Rule 的決策表〔推得：D330、D357〕；
 *   這一列給齊了全部輸入的決策表（D380 的不可能的組合的檢查讀它們，〔推得：D330、D357、D380〕）；`eventPath` 的 Lifecycle 和狀態欄的 Lifecycle（列的位置、
 *   guard 的事件和決策表的 Lifecycle 欄都從它們來，〔推得：D330、D357〕）。guard 和「給齊輸入」的表取 base 和 head 的聯集：新建、刪除、拿掉 guard 或改輸入欄的
 *   表都算到。來源的值的語意改變（或沿依賴被波及）時，受影響的是那一列（`unit` 帶列 ID 和它的 Scenario），relation 是 {@link EXAMPLES_DEPENDENCY_RELATION}。
 *   Lifecycle 的值是行為投影的 digest（`lifecycleElementsDigest`，不含 `key` 和用語，D323、D339）加上刪除狀態；只改 `key` 和用語照 D147 只讓持有引用的
 *   Scenario 受影響。
 * - 值的語意改變的定義往依賴它的定義遞移，每個被波及的定義所在的 Rule 都受影響（`relation` 是 {@link EXPRESSION_DEPENDENCY_RELATION}，
 *   `path` 是被波及的定義在 Rule 裡的位置）。沒有 base 時（`get_impact(refs)`：改之前先查）把給的資源裡的定義全部當成值的語意改變。
 */

export const EXPRESSION_DEPENDENCY_RELATION = 'expression.dependency'
/** 決策表沿依賴受影響（W-03e）。 */
export const DECISION_TABLE_DEPENDENCY_RELATION = 'decisionTable.dependency'
/** 例子列沿依賴受影響（W-03f，D357）。 */
export const EXAMPLES_DEPENDENCY_RELATION = 'examples.dependency'

export type ExpressionDependent = Readonly<{ affected: string; file: string; path: string; changed: string; relation: string; unit?: Readonly<{ id: string; kind: string; holder: string }> }>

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
		copy[key] = typeValue(item)
	}
	return copy
}

/** 一個名詞或定義的「值」的 digest（見檔頭）；不存在時是 undefined。 */
export function valueDigest(world: ExpressionWorld, id: string): string | undefined {
	const noun = world.noun(id)
	if (noun) return sha256({ kind: 'noun', deleted: noun.deleted, type: typeValue(noun.data.type) })
	const table = world.decisionTable(id)
	if (table) return sha256({ kind: 'decisionTable', deleted: table.deleted, value: tableValue(table.table) })
	const definition = world.definition(id)
	if (!definition) return undefined
	const element = definition.element
	return sha256(element.formula
		? { kind: 'formula', deleted: definition.deleted, type: typeValue(element.formula.type), expression: element.formula.expression }
		: { kind: 'predicate', deleted: definition.deleted, predicate: element.predicate?.predicate })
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

/** 一張決策表直接依賴的名詞和定義：欄的來源和輸出的 `{ noun }`（見檔頭的依賴圖）。 */
export function tableDependencies(table: JsonObject): readonly string[] {
	return [...new Set(decisionTableReferences(table).filter(reference => reference.kind !== 'lifecycle').map(reference => reference.target))].sort()
}

/** 一個定義直接依賴的名詞和定義（見檔頭的依賴圖）。 */
export function directDependencies(world: ExpressionWorld, definition: WorldDefinition): readonly string[] {
	const references: ExpressionReference[] = []
	const context = { definition: definition.id, references }
	if (definition.element.formula) {
		const type = definition.element.formula.type
		if (isRecord(type) && typeof (type as Record<string, unknown>).noun === 'string') references.push({ path: '', kind: 'typeNoun', target: (type as Readonly<{ noun: string }>).noun, definition: definition.id })
		walkNode(definition.element.formula.expression, '', context)
	}
	else walkPredicate(definition.element.predicate?.predicate, '', context)
	const found = new Set<string>()
	for (const reference of references) {
		if (reference.kind === 'field') {
			if (reference.list !== undefined) found.add(reference.list)
		}
		else if (reference.kind === 'enumValue') {
			const holder = world.enumValue(reference.target)?.holder
			// 決策表輸出的 enum 值不是公式能引用的 enum（`expression-compile.ts` 報引用不存在），不算依賴。
			if (holder && holder.kind !== 'decisionTable' && holder.id !== definition.id) found.add(holder.id)
		}
		else found.add(reference.target)
	}
	return [...found].sort()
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
	if (seeds.size === 0) return []
	const dependents = new Map<string, string[]>()
	for (const definition of headWorld.definitions()) {
		for (const dependency of directDependencies(headWorld, definition)) dependents.set(dependency, [...(dependents.get(dependency) ?? []), definition.id])
	}
	for (const table of headWorld.decisionTables()) {
		for (const dependency of tableDependencies(table.table)) dependents.set(dependency, [...(dependents.get(dependency) ?? []), table.id])
	}
	const reached = new Map<string, string>()
	const queue = [...seeds.entries()]
	const rows = (): readonly ExpressionDependent[] => exampleRowDependents(head, headWorld, baseWorld, (id) => seeds.get(id) ?? reached.get(id))
	while (queue.length > 0) {
		const [id, source] = queue.shift()!
		for (const dependent of dependents.get(id) ?? []) {
			if (reached.has(dependent) || seeds.has(dependent)) continue
			reached.set(dependent, source)
			queue.push([dependent, source])
		}
	}
	const result: ExpressionDependent[] = [...rows()]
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
 */
export function exampleRowDependencies(examples: StoredExamples, worlds: readonly [ExpressionWorld, ...ExpressionWorld[]], eventPath?: EventPath): readonly string[] {
	const world = worlds[0]
	const found = new Set<string>()
	if (eventPath) found.add(eventPath.lifecycleId)
	for (const each of worlds) {
		if (eventPath) for (const step of guardsOnPath(eventPath.lifecycleId, eventPath.events, each)) found.add(step.table.id)
		for (const table of exampleInputTables(examples, each, eventPath)) found.add(table.id)
	}
	for (const column of [...examples.inputs, ...examples.expects]) {
		const kind = exampleColumnKind(column.source)
		const target = exampleColumnTarget(column.source)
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

/** 例子列的遞移 Impact：`changedBy` 回答一個名詞、定義或決策表是不是值的語意改變（或被波及），是的話回傳造成它的被改資源。 */
function exampleRowDependents(head: DerivedIndex, world: ExpressionWorld, base: ExpressionWorld | undefined, changedBy: (id: string) => string | undefined): readonly ExpressionDependent[] {
	const result: ExpressionDependent[] = []
	for (const resource of head.resources) {
		if (resource.kind !== 'scenario' || !Object.hasOwn(resource.data, EXAMPLES_FIELD)) continue
		const examples = examplesOf(resource.data)
		if (!examples) continue
		const source = exampleRowDependencies(examples, base ? [world, base] : [world], eventPathOf(resource.data)).map(changedBy).find(item => item !== undefined)
		if (source === undefined) continue
		for (const [index, row] of examples.rows.entries()) result.push({ affected: row.id, file: resource.file, path: `/${EXAMPLES_FIELD}/rows/${index}`, changed: source, relation: EXAMPLES_DEPENDENCY_RELATION, unit: { id: row.id, kind: 'exampleRow', holder: resource.id } })
	}
	return result
}

/** 測試用：一個定義的閉包裡的名詞和定義（和 `getExpressionDependencies` 的遞移依賴比對）。 */
export function transitiveDependencies(world: ExpressionWorld, id: string): readonly string[] {
	const closure = closureOf(world, [id])
	return [...closure.nouns, ...[...closure.definitions].filter(item => item !== id)].sort()
}
