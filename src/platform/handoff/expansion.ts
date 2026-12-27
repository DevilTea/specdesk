import type { DerivedIndex, IndexedNode, IndexedResource } from '../derived-index/index'
import { ANCHOR_NOUN_RELATION, ANCHOR_OPERATION_RELATION, ANCHOR_PREDICATE_RELATION, ANCHOR_RELATION } from '../semantic/anchors'
import { decisionTableReferences } from '../semantic/decision-table'
import { worldOutputs } from '../semantic/examples-columns'
import { valueDependencies } from '../semantic/expression-impact'
import { DEFINITION_REF_RELATION, STEP_REF_RELATION } from '../semantic/fragments'
import { DECISION_TABLE_REF_RELATIONS, EXAMPLES_OPERATION_RELATION, EXAMPLES_REF_RELATIONS, EXPRESSION_REF_RELATIONS, indexWorld, LIFECYCLE_PER_RELATION, NOUN_PER_RELATION } from '../semantic/index-contributors'
import { OPERATION_CREATES_RELATION, OPERATION_EVENTS_RELATION, OPERATION_NOUN_RELATIONS, operationReferences } from '../semantic/operation'
import { lifecycleTriggers, operationConditionRules } from '../semantic/operation-lifecycle'
import { compareRules } from '../semantic/rule-rank'
import { LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD, SCENARIO_FIXTURES_FIELD } from '../semantic/schema'

/**
 * 交接範圍的展開（W-03h1、P1-16；18 §2 展開規則第 0、1 步、§2.1「展開」）：從範圍節點算出交接要帶的節點，只看衍生索引，不讀內容以外的東西。
 *
 * **範圍**（18 §2「輸入」、§2.1）：Feature、Rule、Scenario，或一個 Lifecycle。View、Flow、應用、API operation、服務屬於之後階段的模組
 * （D46、D475；沒有 Partition 範圍）。範圍節點不存在、實際上已刪除或不是這四種時丟出 {@link HandoffScopeError}。
 *
 * **第 1 步**（18 §2〔共識：D156、D336〕）：
 * - Feature → 它的 Rule（`parent`）、示範它或它的 Rule 的 Scenario（`demonstrates`）、`constrains` 指向它或它的 Rule 的 Rule；另外用
 *   `motivates` 反查動機 Story。
 * - 用 `constrains` 加進來的 Rule（角色 `constraint`）和範圍內的其他 Rule 一樣沿結構性引用展開；它所屬的 Feature 只列參照，不展開那個
 *   Feature 的其他 Rule，也不帶示範這條 Rule 的 Scenario（18 §2〔推得：D336〕）。
 * - Lifecycle 當範圍（18 §2.1）：從錨定在它上面的 Rule 開始，展開到它們的 Feature，每個 Feature 照上面展開。
 * - Rule、Scenario 當範圍：往外一步（D389）。Rule 帶示範它的 Scenario 和 `constrains` 指向它的 Rule，所屬的
 *   Feature 只列參照、附上動機 Story 的摘要；Scenario 帶它示範的 Rule，那些 Rule 所屬的 Feature 和它直接示範的 Feature 只列參照。
 *
 * **結構性引用再走一步，不遞迴**（18 §2.1）：範圍內節點的結構性引用的目標只列參照（{@link ExpansionReference}），下面兩種例外。範圍內
 * 節點指向範圍外的關係目標（例如 Scenario 另外示範別的 Feature 的 Rule）也只列參照。Scenario 引用的範例資料另外列在 `fixtures`（D91、D93）。
 *
 * **Lifecycle**（W-03h3、P1-25；18 §2.1）：範圍內 Rule 的錨點和決策表的 Lifecycle 條件、範圍內 Scenario 的 `eventPath` 和例子表的狀態欄
 * 指到的 Lifecycle 整份帶進來（{@link HandoffExpansion.lifecycles}，不切片）〔狀態欄：推得 D250、D354〕；範圍是 Lifecycle 時它自己也在裡面。
 * 到這裡為止，不從 Lifecycle 再往外走：錨定在它上面的範圍外 Rule 只列參照（relation 是 {@link LIFECYCLE_ANCHOR_RELATION}，`from` 是那份
 * Lifecycle），這樣 `lifecycles[].anchors` 列到的 Rule 都讀得到〔推得：18 §2.1 的 `anchors` 是「每個轉換、狀態錨定的 Rule」，Lifecycle 整份帶〕。
 * 由操作觸發的事件，`anchors` 也列觸發它的操作上的 condition、permission Rule（D463 (4)）：觸發的操作（relation 是 `operation.events`，`from` 是那份
 * Lifecycle）和那些 Rule（relation 是 {@link OPERATION_ANCHOR_RELATION}，`from` 也是那份 Lifecycle：`references[].from` 是持有引用的範圍內節點，
 * 操作只列參照、不在範圍裡）同樣列參照〔推得：D463 (4)、18 §2、§2.1〕。
 * 片段引用（statement、步驟、決策表的理由）指到的 Lifecycle 照舊只列參照（D324）。
 *
 * **定義沿依賴遞移**（W-03h3；18 §2.1〔共識：D362〕）：範圍內節點引用的名詞、公式、Predicate 和決策表，連同它們依賴的定義，遞移展開定義本身
 * （{@link HandoffExpansion.definitions}），不展開持有它的 Rule 的其他內容：
 * - 起點：範圍內 Rule 自己的公式、Predicate 和決策表；它的公式、Predicate、性質、錨點的 `assume` 的引用（名詞、公式、Predicate、list 的欄位、
 *   enum 的值）、錨點連到的 Predicate、決策表欄的來源和輸出的 `{ noun }`；範圍內 Scenario 例子表的欄（名詞、公式、Predicate、決策表的輸出）和
 *   值（enum 的值、list 的欄位），以及步驟文字的片段引用到的名詞〔推得：D330、D362〕。欄位、enum 的值和決策表的輸出算到持有它的名詞、公式或決策表。
 * - 依賴和 Impact 的依賴圖同一份（`expression-impact.ts`，D330）：公式和 Predicate 的運算式的引用，決策表欄的來源和輸出的 `{ noun }`；建模擴充的邊（D468）：
 *   名詞的 `definedBy`、`set` 的 `of`、ref 的 `list`（D467）、`{ output }`（算到輸出所在的決策表）。所以讀到由定義算出的名詞時，算它的公式、Predicate 或決策表和它們的依賴也展開，
 *   各自在 `pinned.resources` 有一筆。
 * - 展開的名詞不再列參照。展開的公式、Predicate、決策表所在的 Rule 不在範圍內時，那條 Rule 列參照（它的其他內容用 `uri` 讀）；只在依賴鏈上
 *   走到的，relation 是 {@link DEFINITION_DEPENDENCY_RELATION}。這樣走到的範圍外決策表引用的 Lifecycle 只列參照（Lifecycle 不遞迴）。
 * - 名詞和 Lifecycle 的 `per` 指到的主體（17 §9.4）只列參照。
 * - 名詞 `definition` 文字的引用、statement 的引用只列參照，不沿它們展開〔推得：D330、D362〕；展開的名詞的 `definition` 引用到的目標列參照，
 *   `from` 是那個名詞。例子列的檢查另外讀到、但 Scenario 沒有引用的
 *   決策表（`eventPath` 上的 guard、輸入給齊的表，21 §5）不是引用，不展開。
 *
 * **操作**（D463；18 §2.1〔推得：D362、D463〕）：錨在操作上的 Rule 引用的操作當成定義展開（{@link HandoffExpansion.definitions}，種類 `operation`，沒有 `holder`），
 * 依賴是 `params` 和結果的 `changes`、`returns` 的名詞（和 Impact 的邊相同，D468 (3)）。範圍內的 Rule 的運算式讀 Lifecycle 狀態（`{ state, in }`）時，
 * 那份 Lifecycle 比照決策表的 Lifecycle 欄整份帶進來；結果觸發事件的 Lifecycle、`creates` 的 Lifecycle 只列參照（Lifecycle 不遞迴）。錨在同一個操作上、
 * 不在範圍內的 Rule（例如別的 Feature 的權限規則）只列參照，relation 是 {@link OPERATION_ANCHOR_RELATION}。範圍內帶例子表的 Scenario 的受測的操作（`when` 的
 * ref，D464 (1)、D490 (1)）也當成定義展開〔推得：D362、D464〕：例子列的結果和 after 由錨在它上面的 Rule 算，那些 Rule 不在範圍內時照上一句列參照。
 *
 * **已軟刪除**（D58）：實際上已刪除的節點不展開、不列參照；指向它們的引用由 `readiness` 的「失效的關聯」回報（01 §3，D110）。
 *
 * 結果的順序固定（同樣的索引得到同樣的清單）：範圍節點在最前面；Feature 依 ID，底下是它的 Rule（`rank` 再依 ID）；再來是 `constrains`
 * 加進來的 Rule（依 ID）、Scenario（依 ID）。
 */

export const HANDOFF_SCOPE_KINDS = Object.freeze(['feature', 'rule', 'scenario', LIFECYCLE_RESOURCE_KIND] as const)
export type HandoffScopeKind = typeof HANDOFF_SCOPE_KINDS[number]

/**
 * 節點在交接裡的角色：`scope` 是範圍節點本身；`expanded` 是第 1 步展開的 Feature、Rule、Scenario；`constraint` 是用 `constrains` 加進來
 * 的 Rule（D336）。
 */
export type ExpandedRole = 'scope' | 'expanded' | 'constraint'

export type ExpandedNode = Readonly<{ id: string; kind: HandoffScopeKind; role: ExpandedRole }>

/**
 * 只列參照的節點：`relations` 是哪些關係或結構性引用帶到它，`from` 是持有那些引用的範圍內節點（或整份帶進來的 Lifecycle、展開的名詞）。
 * 引用的是內嵌元素（公式、欄位…）時列持有它的資源。
 */
export type ExpansionReference = Readonly<{ id: string; kind: string; relations: readonly string[]; from: readonly string[] }>

/** 動機 Story（18 §2 第 1 步）：`motivates` 是它指向的範圍內（或只列參照）的 Feature。 */
export type ExpandedStory = Readonly<{ id: string; motivates: readonly string[] }>

/** 範圍內 Scenario 引用的範例資料（`fixtures` 清單和例子表的值）。 */
export type ExpandedFixture = Readonly<{ id: string; from: readonly string[] }>

/** 範圍是 Lifecycle 時，它自己在 {@link HandoffExpansion.lifecycles} 裡的 relation。 */
export const LIFECYCLE_SCOPE_RELATION = 'scope'

/** 錨定在整份帶進來的 Lifecycle 上的範圍外 Rule 列參照用的 relation。 */
export const LIFECYCLE_ANCHOR_RELATION = 'lifecycle.anchor'

/** 整份帶進來的 Lifecycle：`relations` 是帶到它的結構性引用（範圍本身是 {@link LIFECYCLE_SCOPE_RELATION}），`from` 是持有那些引用的範圍內節點。 */
export type ExpandedLifecycle = Readonly<{ id: string; relations: readonly string[]; from: readonly string[] }>

/** 定義只在依賴鏈上走到（不是範圍內節點直接引用的）時，持有它的 Rule 列參照用的 relation。 */
export const DEFINITION_DEPENDENCY_RELATION = 'definition.dependency'

/** 錨在展開的操作上、不在範圍內的 Rule 列參照用的 relation（D463）。 */
export const OPERATION_ANCHOR_RELATION = 'operation.anchor'

export type ExpandedDefinitionKind = 'noun' | 'formula' | 'predicate' | 'decisionTable' | 'operation'

/**
 * 沿依賴遞移展開的名詞或定義（D362）。`holder` 是持有公式、Predicate、決策表的 Rule（名詞沒有）；`from` 是引用它、或引用的定義依賴它的範圍內
 * 節點。
 */
export type ExpandedDefinition = Readonly<{ id: string; kind: ExpandedDefinitionKind; holder?: string; from: readonly string[] }>

export type HandoffExpansion = Readonly<{
	scope: Readonly<{ id: string; kind: HandoffScopeKind }>
	nodes: readonly ExpandedNode[]
	references: readonly ExpansionReference[]
	stories: readonly ExpandedStory[]
	fixtures: readonly ExpandedFixture[]
	lifecycles: readonly ExpandedLifecycle[]
	definitions: readonly ExpandedDefinition[]
}>

export type HandoffScopeErrorCode = 'handoff.scope_not_found' | 'handoff.scope_deleted' | 'handoff.scope_kind'

export class HandoffScopeError extends Error {
	readonly code: HandoffScopeErrorCode

	constructor(code: HandoffScopeErrorCode, message: string) {
		super(message)
		this.name = 'HandoffScopeError'
		this.code = code
	}
}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

function isScopeKind(kind: string): kind is HandoffScopeKind {
	return (HANDOFF_SCOPE_KINDS as readonly string[]).includes(kind)
}

/** 範例資料的引用（Scenario 的 `fixtures` 清單和例子表的值）：目標列在 `fixtures`，不列參照。 */
const FIXTURE_RELATIONS: readonly string[] = Object.freeze([SCENARIO_FIXTURES_FIELD, EXAMPLES_REF_RELATIONS.fixture])

/** 把 Lifecycle 整份帶進來的結構性引用（見檔頭）。 */
const LIFECYCLE_RELATIONS: ReadonlySet<string> = new Set([ANCHOR_RELATION, DECISION_TABLE_REF_RELATIONS.lifecycle, 'eventPath.lifecycle', EXAMPLES_REF_RELATIONS.lifecycle, EXPRESSION_REF_RELATIONS.state])

/** 定義遞移展開的起點（見檔頭）。步驟文字的片段引用另外看目標是不是名詞。 */
const DEFINITION_RELATIONS: ReadonlySet<string> = new Set([
	...Object.values(EXPRESSION_REF_RELATIONS),
	ANCHOR_NOUN_RELATION,
	ANCHOR_OPERATION_RELATION,
	ANCHOR_PREDICATE_RELATION,
	DECISION_TABLE_REF_RELATIONS.noun,
	DECISION_TABLE_REF_RELATIONS.formula,
	DECISION_TABLE_REF_RELATIONS.predicate,
	DECISION_TABLE_REF_RELATIONS.typeNoun,
	EXAMPLES_REF_RELATIONS.noun,
	EXAMPLES_REF_RELATIONS.formula,
	EXAMPLES_REF_RELATIONS.predicate,
	EXAMPLES_REF_RELATIONS.output,
	EXAMPLES_REF_RELATIONS.enumValue,
	EXAMPLES_REF_RELATIONS.field,
])

class Expansion {
	readonly #index: DerivedIndex
	readonly #resources: ReadonlyMap<string, IndexedResource>
	readonly #nodes = new Map<string, ExpandedNode>()
	readonly #referenceFeatures = new Map<string, Set<string>>()

	constructor(index: DerivedIndex) {
		this.#index = index
		const resources = new Map<string, IndexedResource>()
		for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource)
		this.#resources = resources
	}

	/** 這個 ID 沒有刪除的節點（重複的 ID 取第一個，另有 `validation.duplicate_id`）。 */
	live(id: string, kind?: string): IndexedNode | undefined {
		return this.#index.resolve(id).find(node => !node.deleted && (kind === undefined || node.kind === kind))
	}

	add(id: string, kind: HandoffScopeKind, role: ExpandedRole): void {
		const existing = this.#nodes.get(id)
		// 同一個節點從兩條路進來時留範圍內的角色：範圍節點、第 1 步展開的節點都比 `constrains` 加進來的優先。
		if (!existing || (existing.role === 'constraint' && role !== 'constraint')) this.#nodes.set(id, { id, kind, role })
	}

	has(id: string): boolean {
		return this.#nodes.has(id)
	}

	/** 引用這個 ID 的節點（沒有刪除、種類相符），依 ID。 */
	referrers(target: string, relation: string, kind: string): readonly string[] {
		const found = new Set<string>()
		for (const reference of this.#index.referencesTo(target)) {
			if (reference.relation !== relation || reference.source.kind !== kind || reference.source.deleted) continue
			found.add(reference.source.id)
		}
		return [...found].sort(compareCodeUnits)
	}

	/** Feature 底下沒有刪除的 Rule，照 `rank` 再依 ID。 */
	rulesOf(feature: string): readonly string[] {
		return this.referrers(feature, RULE_PARENT_FIELD, 'rule')
			.map(id => ({ id, rank: this.#resources.get(id)?.data.rank }))
			.sort(compareRules)
			.map(rule => rule.id)
	}

	parentOf(rule: string): string | undefined {
		const parent = this.#resources.get(rule)?.data[RULE_PARENT_FIELD]
		return typeof parent === 'string' && this.live(parent, 'feature') ? parent : undefined
	}

	/** 第 1 步：Feature 和它的 Rule、Scenario、`constrains` 加進來的 Rule。 */
	feature(id: string, role: ExpandedRole): void {
		this.add(id, 'feature', role)
		const rules = this.rulesOf(id)
		for (const rule of rules) this.add(rule, 'rule', 'expanded')
		for (const target of [id, ...rules]) {
			for (const scenario of this.referrers(target, 'demonstrates', 'scenario')) this.add(scenario, 'scenario', 'expanded')
			for (const rule of this.referrers(target, 'constrains', 'rule')) this.constraint(rule)
		}
	}

	/** 用 `constrains` 加進來的 Rule：所屬的 Feature 只列參照（D336）。已經在範圍內的不改角色。 */
	constraint(rule: string): void {
		if (this.has(rule)) return
		this.add(rule, 'rule', 'constraint')
	}

	/** 所屬或示範的 Feature 只列參照（`from` 是帶到它的範圍內節點）。 */
	referenceFeature(feature: string, from: string): void {
		const list = this.#referenceFeatures.get(feature) ?? new Set<string>()
		list.add(from)
		this.#referenceFeatures.set(feature, list)
	}

	result(scope: Readonly<{ id: string; kind: HandoffScopeKind }>, storyFeatures: readonly string[]): HandoffExpansion {
		const all = [...this.#nodes.values()]
		const features = all.filter(node => node.kind === 'feature').sort((a, b) => compareCodeUnits(a.id, b.id))
		const ruleOrder = (ids: readonly ExpandedNode[]) => ids.map(node => ({ node, id: node.id, rank: this.#resources.get(node.id)?.data.rank })).sort(compareRules).map(item => item.node)
		const ordered: ExpandedNode[] = []
		const placed = new Set<ExpandedNode>()
		const push = (node: ExpandedNode) => {
			if (placed.has(node)) return
			placed.add(node)
			ordered.push(node)
		}
		push(this.#nodes.get(scope.id)!)
		for (const feature of features) {
			push(feature)
			for (const rule of ruleOrder(all.filter(node => node.kind === 'rule' && node.role !== 'constraint' && this.#resources.get(node.id)?.data[RULE_PARENT_FIELD] === feature.id))) push(rule)
		}
		// 所屬的 Feature 不在範圍內的 Rule（Rule、Scenario 當範圍時）、`constrains` 加進來的 Rule、Scenario，各依 ID。
		for (const node of all.filter(node => node.kind === 'rule' && node.role !== 'constraint').sort((a, b) => compareCodeUnits(a.id, b.id))) push(node)
		for (const node of all.filter(node => node.role === 'constraint').sort((a, b) => compareCodeUnits(a.id, b.id))) push(node)
		for (const node of all.filter(node => node.kind === 'scenario').sort((a, b) => compareCodeUnits(a.id, b.id))) push(node)
		for (const node of all) push(node)

		// `constrains` 加進來的 Rule 所屬的 Feature（D336）。
		for (const node of ordered) {
			if (node.role !== 'constraint') continue
			const parent = this.parentOf(node.id)
			if (parent && !this.has(parent)) this.referenceFeature(parent, node.id)
		}

		const references = new Map<string, { id: string; kind: string; relations: Set<string>; from: Set<string> }>()
		const refer = (id: string, kind: string, relation: string, from: string) => {
			const entry = references.get(id) ?? { id, kind, relations: new Set<string>(), from: new Set<string>() }
			entry.relations.add(relation)
			entry.from.add(from)
			references.set(id, entry)
		}
		for (const [feature, from] of this.#referenceFeatures) {
			if (this.has(feature)) continue
			for (const source of from) refer(feature, 'feature', RULE_PARENT_FIELD, source)
		}
		const fixtures = new Map<string, Set<string>>()
		const lifecycles = new Map<string, { relations: Set<string>; from: Set<string> }>()
		const lifecycle = (id: string, relation: string, from?: string) => {
			const entry = lifecycles.get(id) ?? { relations: new Set<string>(), from: new Set<string>() }
			entry.relations.add(relation)
			if (from !== undefined) entry.from.add(from)
			lifecycles.set(id, entry)
		}
		if (scope.kind === LIFECYCLE_RESOURCE_KIND) lifecycle(scope.id, LIFECYCLE_SCOPE_RELATION)

		// 定義的遞移展開（D362）：每個範圍內節點的起點，沿依賴圖走。
		const world = indexWorld(this.#index)
		const outputs = worldOutputs(world)
		const definitionKind = (id: string): ExpandedDefinitionKind | undefined => {
			if (this.live(id, 'operation')) return 'operation'
			const noun = world.noun(id)
			if (noun) return noun.deleted ? undefined : 'noun'
			const definition = world.definition(id)
			if (definition) return definition.deleted ? undefined : definition.kind
			const table = world.decisionTable(id)
			return table && !table.deleted ? 'decisionTable' : undefined
		}
		/** 引用的目標算到哪個名詞或定義：欄位、enum 的值、決策表的輸出算到持有它的。沒有刪除的才算。 */
		const definitionOf = (target: string): string | undefined => {
			if (this.live(target, 'operation')) return target
			if (world.noun(target) || world.definition(target) || world.decisionTable(target)) return definitionKind(target) ? target : undefined
			const holder = outputs.get(target)?.table.id ?? world.enumValue(target)?.holder.id ?? this.#index.elements.get(target)?.find(item => !item.deleted)?.holder.id
			return holder !== undefined && holder !== target && definitionKind(holder) && !world.rule(holder) ? holder : undefined
		}
		const direct = new Map<string, Set<string>>()
		const root = (node: string, id: string) => {
			const list = direct.get(node) ?? new Set<string>()
			list.add(id)
			direct.set(node, list)
		}
		for (const node of ordered) {
			if (node.kind !== 'rule') continue
			for (const definition of world.definitionsOf(node.id)) if (!definition.deleted) root(node.id, definition.id)
			const table = world.decisionTableOf(node.id)
			if (table && !table.deleted) root(node.id, table.id)
		}

		for (const node of ordered) {
			for (const reference of this.#index.referencesFrom(node.id)) {
				if (reference.container) continue
				// 受測的操作（D464）：是操作時當成定義展開；指到名詞或別的種類時由同一個片段的 `step.ref` 那一筆處理。
				if (reference.relation === EXAMPLES_OPERATION_RELATION) {
					if (this.live(reference.target, 'operation')) root(node.id, reference.target)
					continue
				}
				if (LIFECYCLE_RELATIONS.has(reference.relation) && this.live(reference.target, LIFECYCLE_RESOURCE_KIND)) {
					lifecycle(reference.target, reference.relation, node.id)
					continue
				}
				if (DEFINITION_RELATIONS.has(reference.relation) || (reference.relation === STEP_REF_RELATION && world.noun(reference.target) !== undefined)) {
					const definition = definitionOf(reference.target)
					if (definition !== undefined) {
						root(node.id, definition)
						// 名詞和操作整個在 `definitions` 裡，不再列參照；公式、Predicate、決策表所在的 Rule 照下面列參照。
						if (world.noun(definition) || definitionKind(definition) === 'operation') continue
					}
				}
				if (this.has(reference.target)) continue
				const targets = this.#index.resolveTarget(reference.target).filter(target => !target.deleted)
				const target = targets[0]
				if (!target) continue
				if (FIXTURE_RELATIONS.includes(reference.relation)) {
					const list = fixtures.get(reference.target) ?? new Set<string>()
					list.add(node.id)
					fixtures.set(reference.target, list)
					continue
				}
				// 內嵌元素（公式、Predicate、欄位、enum 值）不是節點：參照列持有它的資源（內容用那個資源的 `uri` 讀）。
				const element = this.#index.resolve(reference.target).length === 0 ? this.#index.elements.get(reference.target)?.find(item => !item.deleted) : undefined
				if (!element) {
					refer(reference.target, target.kind, reference.relation, node.id)
					continue
				}
				const holder = this.live(element.holder.id)
				if (holder && !this.has(holder.id)) refer(holder.id, holder.kind, reference.relation, node.id)
			}
		}

		const definitions = new Map<string, { kind: ExpandedDefinitionKind; holder?: string; from: Set<string> }>()
		for (const [node, roots] of direct) {
			const seen = new Set<string>()
			const queue = [...roots].sort(compareCodeUnits)
			while (queue.length > 0) {
				const id = queue.shift()!
				if (seen.has(id)) continue
				seen.add(id)
				const kind = definitionKind(id)
				if (!kind) continue
				const holder = kind === 'noun' ? undefined : world.definition(id)?.rule ?? world.decisionTable(id)?.rule
				const entry = definitions.get(id) ?? { kind, ...(holder === undefined ? {} : { holder }), from: new Set<string>() }
				entry.from.add(node)
				definitions.set(id, entry)
				// 只在依賴鏈上走到的定義：持有它的範圍外 Rule 列參照；它是決策表時，引用的 Lifecycle 也只列參照（Lifecycle 不遞迴）。
				if (holder !== undefined && !this.has(holder) && this.live(holder, 'rule')) {
					if (!roots.has(id)) refer(holder, 'rule', DEFINITION_DEPENDENCY_RELATION, node)
					const table = world.decisionTable(id)
					for (const reference of table ? decisionTableReferences(table.table) : []) {
						if (reference.kind === 'lifecycle' && !this.has(reference.target) && this.live(reference.target, LIFECYCLE_RESOURCE_KIND)) refer(reference.target, LIFECYCLE_RESOURCE_KIND, DECISION_TABLE_REF_RELATIONS.lifecycle, node)
					}
				}
				if (kind === 'operation') {
					// 操作（D463）：依賴是 `params`、`changes`、`returns`、`choices` 的名詞；觸發事件和 `creates` 的 Lifecycle 只列參照。
					for (const reference of operationReferences(this.#resources.get(id)?.data ?? {})) {
						if (OPERATION_NOUN_RELATIONS.includes(reference.relation)) queue.push(reference.target)
						else if ((reference.relation === OPERATION_EVENTS_RELATION || reference.relation === OPERATION_CREATES_RELATION) && !this.has(reference.target) && this.live(reference.target, LIFECYCLE_RESOURCE_KIND)) refer(reference.target, LIFECYCLE_RESOURCE_KIND, reference.relation, id)
					}
					continue
				}
				queue.push(...valueDependencies(world, id))
			}
		}
		// 錨在展開的操作上、不在範圍內的 Rule（D463）：只列參照。
		for (const [id, entry] of definitions) {
			if (entry.kind !== 'operation') continue
			for (const rule of this.referrers(id, ANCHOR_OPERATION_RELATION, 'rule')) if (!this.has(rule) && this.live(rule, 'rule')) refer(rule, 'rule', OPERATION_ANCHOR_RELATION, id)
		}
		// 錨定在帶進來的 Lifecycle 上的範圍外 Rule：`lifecycles[].anchors` 會列到，這裡列參照。
		for (const id of lifecycles.keys()) {
			for (const rule of this.referrers(id, ANCHOR_RELATION, 'rule')) if (!this.has(rule) && this.live(rule, 'rule')) refer(rule, 'rule', LIFECYCLE_ANCHOR_RELATION, id)
			// 由操作觸發的事件（D463 (4)）：`lifecycles[].anchors` 也列觸發它的操作上的 condition、permission Rule，操作和那些 Rule 列參照（操作展開成定義時下面拿掉）。
			// `from` 都是這份 Lifecycle：`references[].from` 是持有引用的範圍內節點（18 §2），Rule 由它的 `anchors` 列到，比照 `lifecycle.anchor`。
			for (const operation of new Set([...lifecycleTriggers(world, id).values()].flat().map(item => item.operation))) {
				refer(operation, 'operation', OPERATION_EVENTS_RELATION, id)
				for (const item of operationConditionRules(world, operation)) if (!this.has(item.rule) && this.live(item.rule, 'rule')) refer(item.rule, 'rule', OPERATION_ANCHOR_RELATION, id)
			}
		}
		// 展開的名詞的 `definition` 文字引用的目標只列參照（18 §2.1）。引用到自己或別的展開的名詞時，下面會從參照拿掉。
		for (const [id, entry] of definitions) {
			if (entry.kind !== 'noun') continue
			for (const reference of this.#index.referencesFrom(id)) {
				if (reference.container || (reference.relation !== DEFINITION_REF_RELATION && reference.relation !== NOUN_PER_RELATION) || this.has(reference.target)) continue
				const target = this.#index.resolveTarget(reference.target).find(item => !item.deleted)
				if (target) refer(reference.target, target.kind, reference.relation, id)
			}
		}
		// 帶進來的 Lifecycle 的 `per`（17 §1.1）指到的主體：和名詞的 `per` 一樣只列參照。
		for (const id of lifecycles.keys()) {
			for (const reference of this.#index.referencesFrom(id)) {
				if (reference.relation !== LIFECYCLE_PER_RELATION || this.has(reference.target)) continue
				const target = this.#index.resolveTarget(reference.target).find(item => !item.deleted)
				if (target) refer(reference.target, target.kind, reference.relation, id)
			}
		}
		// 整份帶進來的 Lifecycle 和名詞不另外列參照（片段引用也指到它們時也一樣）。
		for (const id of [...lifecycles.keys(), ...[...definitions].filter(([, entry]) => entry.kind === 'noun' || entry.kind === 'operation').map(([id]) => id)]) references.delete(id)

		const stories = new Map<string, Set<string>>()
		for (const feature of storyFeatures) {
			for (const story of this.referrers(feature, 'motivates', 'story')) {
				const list = stories.get(story) ?? new Set<string>()
				list.add(feature)
				stories.set(story, list)
			}
		}

		const sorted = <T extends Readonly<{ id: string }>>(list: readonly T[]) => [...list].sort((a, b) => compareCodeUnits(a.id, b.id))
		return Object.freeze({
			scope,
			nodes: Object.freeze(ordered),
			references: Object.freeze(sorted([...references.values()].map(entry => Object.freeze({ id: entry.id, kind: entry.kind, relations: Object.freeze([...entry.relations].sort(compareCodeUnits)), from: Object.freeze([...entry.from].sort(compareCodeUnits)) })))),
			stories: Object.freeze(sorted([...stories].map(([id, motivates]) => Object.freeze({ id, motivates: Object.freeze([...motivates].sort(compareCodeUnits)) })))),
			fixtures: Object.freeze(sorted([...fixtures].map(([id, from]) => Object.freeze({ id, from: Object.freeze([...from].sort(compareCodeUnits)) })))),
			lifecycles: Object.freeze(sorted([...lifecycles].map(([id, entry]) => Object.freeze({ id, relations: Object.freeze([...entry.relations].sort(compareCodeUnits)), from: Object.freeze([...entry.from].sort(compareCodeUnits)) })))),
			definitions: Object.freeze(sorted([...definitions].map(([id, entry]) => Object.freeze({ id, kind: entry.kind, ...(entry.holder === undefined ? {} : { holder: entry.holder }), from: Object.freeze([...entry.from].sort(compareCodeUnits)) })))),
		})
	}
}

/** 展開一個交接範圍（見檔頭）。 */
export function expandHandoffScope(index: DerivedIndex, scopeId: string): HandoffExpansion {
	const candidates = index.resolve(scopeId)
	if (candidates.length === 0) throw new HandoffScopeError('handoff.scope_not_found', `${scopeId} is not a node of this version; a handoff scope is the internal ID of a Feature, Rule, Scenario or Lifecycle (18 §2).`)
	const node = candidates.find(candidate => !candidate.deleted)
	if (!node) throw new HandoffScopeError('handoff.scope_deleted', `The ${candidates[0]!.kind} ${scopeId} is deleted in this version (D58); restore it, or hand off another scope.`)
	if (!isScopeKind(node.kind)) throw new HandoffScopeError('handoff.scope_kind', `${scopeId} is a ${node.kind}; a handoff scope is a Feature, Rule, Scenario or Lifecycle (18 §2).`)
	const scope = { id: scopeId, kind: node.kind }
	const expansion = new Expansion(index)
	const storyFeatures: string[] = []

	switch (node.kind) {
		case 'feature':
			expansion.feature(scopeId, 'scope')
			storyFeatures.push(scopeId)
			break
		case 'rule': {
			expansion.add(scopeId, 'rule', 'scope')
			for (const scenario of expansion.referrers(scopeId, 'demonstrates', 'scenario')) expansion.add(scenario, 'scenario', 'expanded')
			for (const rule of expansion.referrers(scopeId, 'constrains', 'rule')) expansion.constraint(rule)
			const parent = expansion.parentOf(scopeId)
			if (parent) {
				expansion.referenceFeature(parent, scopeId)
				storyFeatures.push(parent)
			}
			break
		}
		case 'scenario': {
			expansion.add(scopeId, 'scenario', 'scope')
			for (const reference of index.referencesFrom(scopeId)) {
				if (reference.relation !== 'demonstrates') continue
				// 直接示範 Feature 的：那個 Feature 是關係的目標，照一般的規則只列參照（`result`）。
				if (!expansion.live(reference.target, 'rule')) continue
				expansion.add(reference.target, 'rule', 'expanded')
				const parent = expansion.parentOf(reference.target)
				if (parent) expansion.referenceFeature(parent, reference.target)
			}
			break
		}
		case LIFECYCLE_RESOURCE_KIND: {
			expansion.add(scopeId, LIFECYCLE_RESOURCE_KIND, 'scope')
			const features = new Set<string>()
			const orphans: string[] = []
			for (const rule of expansion.referrers(scopeId, ANCHOR_RELATION, 'rule')) {
				const parent = expansion.parentOf(rule)
				if (parent) features.add(parent)
				else orphans.push(rule)
			}
			for (const feature of [...features].sort(compareCodeUnits)) {
				expansion.feature(feature, 'expanded')
				storyFeatures.push(feature)
			}
			// 所屬的 Feature 解析不到的 Rule（繞過服務的檔案）照樣列出。
			for (const rule of orphans) expansion.add(rule, 'rule', 'expanded')
			break
		}
	}
	return expansion.result(scope, storyFeatures)
}
