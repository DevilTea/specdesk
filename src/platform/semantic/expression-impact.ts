import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex } from '../derived-index/index'
import { closureOf } from './expression-compile'
import { walkNode, walkPredicate, type ExpressionReference } from './expression-format'
import type { ExpressionWorld, WorldDefinition } from './expression-world'
import { indexWorld } from './index-contributors'

/**
 * 公式和 Predicate 的遞移 Impact（W-03d；21 §5「值的語意改變沿依賴遞移」〔共識：D330〕〔推得：D330、D359〕，D147）。
 *
 * - **依賴圖**：節點是名詞、公式、Predicate（決策表和例子列在 W-03e、W-03f 加上）；邊是運算式的引用：`noun`、`formula`、`predicate`、`sum`
 *   的 `list`、公式型別的 `{ noun }`、`{ field }` 所在的 list 名詞、enum 字面值所屬的名詞或公式。這就是編譯後 `getExpressionDependencies`
 *   的直接依賴（測試比對），從存放的格式算，所以有錯、編譯不過的定義照樣算得出 Impact。整個 Workspace 一張圖，從衍生索引算。
 * - **值的語意改變**（{@link valueDigest}）：名詞的 `type`（包括單位；不含元素的 `title`、欄位的 `key`：引用存 ID，改它們不改變任何定義的值）；
 *   公式的 `type` 和運算式；Predicate 的運算式；定義出現、消失，或實際的刪除狀態改變。只改 `key`、`title`、statement 是說明文字，不在這裡：
 *   那照 D147 只讓直接引用的一方受影響（`impact.ts` 的反向查詢，包括引用這個資源裡的內嵌元素的一方）。
 * - 值的語意改變的定義往依賴它的定義遞移，每個被波及的定義所在的 Rule 都受影響（`relation` 是 {@link EXPRESSION_DEPENDENCY_RELATION}，
 *   `path` 是被波及的定義在 Rule 裡的位置）。沒有 base 時（`get_impact(refs)`：改之前先查）把給的資源裡的定義全部當成值的語意改變。
 */

export const EXPRESSION_DEPENDENCY_RELATION = 'expression.dependency'

export type ExpressionDependent = Readonly<{ affected: string; file: string; path: string; changed: string; relation: string }>

function sha256(value: unknown): string {
	return createHash('sha256').update(canonicalJsonStringify(value ?? null)).digest('hex')
}

/** 名詞型別裡和值無關的部分拿掉：元素的 `title`、欄位的 `key`（D358：引用存 ID）。 */
function typeValue(type: unknown): unknown {
	if (Array.isArray(type)) return type.map(typeValue)
	if (!isRecord(type)) return type
	const copy: Record<string, unknown> = {}
	for (const [key, item] of Object.entries(type)) {
		if (key === 'title') continue
		if (key === 'key' && typeof type.id === 'string') continue
		copy[key] = typeValue(item)
	}
	return copy
}

/** 一個名詞或定義的「值」的 digest（見檔頭）；不存在時是 undefined。 */
export function valueDigest(world: ExpressionWorld, id: string): string | undefined {
	const noun = world.noun(id)
	if (noun) return sha256({ kind: 'noun', deleted: noun.deleted, type: typeValue(noun.data.type) })
	const definition = world.definition(id)
	if (!definition) return undefined
	const element = definition.element
	return sha256(element.formula
		? { kind: 'formula', deleted: definition.deleted, type: typeValue(element.formula.type), expression: element.formula.expression }
		: { kind: 'predicate', deleted: definition.deleted, predicate: element.predicate?.predicate })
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
			if (holder && holder.id !== definition.id) found.add(holder.id)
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
		for (const world of base ? [head, base] : [head]) for (const definition of world.definitionsOf(source)) consider(definition.id, source)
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
	if (seeds.size === 0) return []
	const dependents = new Map<string, string[]>()
	for (const definition of headWorld.definitions()) {
		for (const dependency of directDependencies(headWorld, definition)) dependents.set(dependency, [...(dependents.get(dependency) ?? []), definition.id])
	}
	const reached = new Map<string, string>()
	const queue = [...seeds.entries()]
	while (queue.length > 0) {
		const [id, source] = queue.shift()!
		for (const dependent of dependents.get(id) ?? []) {
			if (reached.has(dependent) || seeds.has(dependent)) continue
			reached.set(dependent, source)
			queue.push([dependent, source])
		}
	}
	const result: ExpressionDependent[] = []
	for (const [id, source] of reached) {
		const definition = headWorld.definition(id)
		if (!definition?.file) continue
		result.push({ affected: definition.rule, file: definition.file, path: definition.element.path, changed: source, relation: EXPRESSION_DEPENDENCY_RELATION })
	}
	return result
}

/** 測試用：一個定義的閉包裡的名詞和定義（和 `getExpressionDependencies` 的遞移依賴比對）。 */
export function transitiveDependencies(world: ExpressionWorld, id: string): readonly string[] {
	const closure = closureOf(world, [id])
	return [...closure.nouns, ...[...closure.definitions].filter(item => item !== id)].sort()
}
