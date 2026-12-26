import { isRecord, type JsonObject } from '../../domain/validation'
import { anchorsOf, isOperationAnchor, type OperationAnchor } from './anchors'
import { ruleEffects, type RuleEffect } from './expression-format'
import type { ExpressionWorld, WorldOperation } from './expression-world'
import { fragmentRefs } from './fragments'
import { listMap, mapSet } from './list-map'
import { operationChoices } from './operation'

/**
 * 受測的操作（建模擴充第 5 步；11 §2「受測的操作和結果」〔共識：D464、D490〕）：帶例子表的 Scenario 最多一個受測的操作，寫在 `when` 步驟的 `ref` 片段，
 * 存操作 ID（MCP 寫 `{{ref:<操作 key>}}`）。只有 `when` 裡指向操作的 ref 算受測；`given`、`then` 的 ref 指向操作是種類不對（validate 照 D110 報）。
 *
 * 片段的種類寫入時不檢查（D110），所以這裡分兩層：
 * - {@link whenRefs}：`when` 步驟裡的 ref 片段指到的 ID（不看種類，寫入時拒絕「寫了 `{ outcome }`／`{ after }` 卻沒有受測的操作」用，A 級）。
 * - {@link operationUnderTest}：其中是操作的那些（要看 Workspace，validate、一致性檢查、讀取和 Impact 用）。兩個以上時沒有受測的操作，validate 報 B 級。
 */

/** 一個 Scenario 的 `when` 步驟裡的 ref 片段指到的 ID（照出現的順序，不重複；格式不對的步驟略過）。 */
export function whenRefs(data: Readonly<Record<string, unknown>>): readonly string[] {
	const steps = data.when
	if (!Array.isArray(steps)) return []
	const found = new Set<string>()
	for (const step of steps) if (isRecord(step)) for (const { id } of fragmentRefs(step.text)) found.add(id)
	return [...found]
}

/** 查一個 ID 是不是操作（存在就算，軟刪除的也算：指到已刪除的目標由 validate 的一般規則警告，D110、D257）。 */
export type OperationLookup = (id: string) => unknown

/**
 * 一個 Scenario 的受測的操作：`operations` 是 `when` 的 ref 指到的操作（照出現的順序）；剛好一個時是 `id`，零個或兩個以上時沒有 `id`（兩個以上是 B 級，
 * D490 (1)）。
 */
export type OperationUnderTest = Readonly<{ id?: string; operations: readonly string[] }>

export function operationUnderTest(data: Readonly<Record<string, unknown>>, operation: OperationLookup): OperationUnderTest {
	const operations = whenRefs(data).filter(id => operation(id) !== undefined)
	return operations.length === 1 ? { id: operations[0]!, operations } : { operations }
}

/**
 * 只屬於這一次呼叫、操作前後值相同的名詞（設計 docs/rfc/research/logic-extension.md §4.1、§4.3）：列在操作的 `params`，沒有列在這個操作任何結果的 `changes`（列在 `changes` 的是存下來的資料），和系統自己挑的
 * （`choices`，D524；不能同時列在 `changes`）。
 */
export function callParams(operation: Pick<WorldOperation, 'data' | 'outcomes'>): readonly string[] {
	const stored = new Set(operation.outcomes.flatMap(outcome => outcome.changes))
	const params: readonly unknown[] = Array.isArray(operation.data.params) ? operation.data.params : []
	return [...new Set([...params.filter((noun): noun is string => typeof noun === 'string'), ...operationChoices(operation.outcomes)])].filter(noun => !stored.has(noun))
}

/** 錨在一個操作上的 Rule（實際上沒有刪除的）和它在這個操作上的錨點（帶在 `anchors` 裡的位置）。 */
export type OperationAnchoredRule = Readonly<{ rule: string; data: JsonObject; anchors: readonly (OperationAnchor & Readonly<{ index: number }>)[] }>

const anchoredRules = new WeakMap<ExpressionWorld, ReadonlyMap<string, readonly OperationAnchoredRule[]>>()

/**
 * 錨在這個操作上的 Rule（每份世界建一次「操作 → Rule」的對照，依 `world.rules()` 的順序）：例子表的結果、after、錨在操作上的 invariant（`examples-check.ts`）、
 * Impact 的例子列依賴（`expression-impact.ts`）共用。實際上已刪除的 Rule 不算。
 */
export function operationAnchoredRules(world: ExpressionWorld, operationId: string): readonly OperationAnchoredRule[] {
	let byOperation = anchoredRules.get(world)
	if (!byOperation) {
		const built = new Map<string, OperationAnchoredRule[]>()
		for (const rule of world.rules()) {
			if (world.ruleDeleted(rule.id)) continue
			const anchors = new Map<string, (OperationAnchor & { index: number })[]>()
			for (const [index, anchor] of anchorsOf(rule.data).entries()) {
				if (!isOperationAnchor(anchor)) continue
				anchors.set(anchor.operationId, [...anchors.get(anchor.operationId) ?? [], { ...anchor, index }])
			}
			for (const [operation, list] of anchors) built.set(operation, [...built.get(operation) ?? [], { rule: rule.id, data: rule.data, anchors: list }])
		}
		anchoredRules.set(world, byOperation = built)
	}
	return byOperation.get(operationId) ?? []
}

/**
 * 一個受測的操作的結果會改的、也有 `effect` 的地方（Impact、交接和矛盾範圍用）：錨在它上面的 Rule、那些 Rule 在這個操作上的錨點連到的 Predicate、
 * condition／permission Rule 的決策表，和 `effect` 的 `set` 引用的名詞、定義（Rule 的效果都算：效果的 `outcome` 是哪個操作的結果由錨點決定）。
 */
export function operationTestDependencies(world: ExpressionWorld, operationId: string): Readonly<{ rules: readonly string[]; predicates: readonly string[]; tables: readonly string[]; effects: readonly RuleEffect[] }> {
	const rules: string[] = []
	const predicates = new Set<string>()
	const tables = new Set<string>()
	const effects: RuleEffect[] = []
	for (const entry of operationAnchoredRules(world, operationId)) {
		rules.push(entry.rule)
		for (const anchor of entry.anchors) if (anchor.predicate !== undefined) predicates.add(anchor.predicate)
		if (entry.anchors.some(anchor => anchor.kind === 'condition' || anchor.kind === 'permission')) {
			const table = world.decisionTableOf(entry.rule)
			if (table && !table.deleted) tables.add(table.id)
		}
		const outcomes = new Set(entry.anchors.filter(anchor => anchor.kind === 'effect').flatMap(anchor => anchor.outcome === undefined ? [] : [anchor.outcome]))
		for (const effect of ruleEffects(entry.data.expression)) if (outcomes.has(effect.outcome)) effects.push(effect)
	}
	return { rules, predicates: [...predicates], tables: [...tables], effects }
}

/**
 * 同一個結果的好幾個 `effect` 用 `map` 分開改同一個 list 名詞時（有 `edit` 的用 `list-map.ts` 的 `mergedListEntry`），`onlyIf` 要照合起來的那一筆看（D495 (2)、D509）：這個 `effect` 的 `map` 加上別的 `effect` 改的、和它改的欄位有
 * `onlyIf` 關係的欄位（一路連過去的都算）；兩個都改的欄位照這個 `effect`。沒有這種欄位時是同一個物件。
 * `with` 是補了欄位進來的 `effect`。
 */
export function jointEffect(world: ExpressionWorld, effect: RuleEffect, others: readonly RuleEffect[]): Readonly<{ effect: RuleEffect; with: readonly RuleEffect[] }> {
	const joined = new Set<RuleEffect>()
	const set: Record<string, unknown> = { ...effect.set }
	for (const [noun, entry] of Object.entries(effect.set)) {
		const type = world.noun(noun)?.type
		const own = mapSet(entry)
		if (type?.type !== 'list' || !type.fields.some(field => field.type.onlyIf) || !own) continue
		const related = new Set(Object.keys(own))
		for (let size = -1; size !== related.size;) {
			size = related.size
			for (const field of type.fields) {
				for (const governor of Object.keys(field.type.onlyIf ?? {})) {
					if (related.has(field.id)) related.add(governor)
					else if (related.has(governor)) related.add(field.id)
				}
			}
		}
		const added: Record<string, unknown> = {}
		for (const other of others) {
			const mapped = other === effect ? undefined : mapSet(other.set[noun])
			if (!mapped) continue
			for (const [field, value] of Object.entries(mapped)) {
				if (!related.has(field) || Object.hasOwn(own, field) || Object.hasOwn(added, field)) continue
				added[field] = value
				joined.add(other)
			}
		}
		if (Object.keys(added).length === 0) continue
		set[noun] = listMap({ ...own, ...added })
	}
	return { effect: joined.size > 0 ? { ...effect, set } : effect, with: [...joined] }
}
