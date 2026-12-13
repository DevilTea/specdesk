import type { DerivedIndex, IndexedNode, IndexedResource } from '../derived-index/index'
import { compareRules } from '../semantic/rule-rank'
import { LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD, SCENARIO_FIXTURES_FIELD } from '../semantic/schema'
import { ANCHOR_RELATION } from '../semantic/anchors'
import { EXAMPLES_REF_RELATIONS } from '../semantic/index-contributors'

/**
 * 交接範圍的展開（W-03h1、P1-16；18 §2 展開規則第 0、1 步、§2.1「展開」）：從範圍節點算出交接要帶的節點，只看衍生索引，不讀內容以外的東西。
 *
 * **範圍**（18 §2「輸入」、§2.1）：Feature、Rule、Scenario，或一個 Lifecycle。View、Flow、Partition、API operation 屬於之後階段的模組
 * （D46）。範圍節點不存在、實際上已刪除或不是這四種時丟出 {@link HandoffScopeError}。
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
 * **結構性引用再走一步，不遞迴**（18 §2.1）：範圍內節點的結構性引用（錨點、決策表條件、`eventPath`、例子表的欄、statement 和步驟的引用片段、
 * 公式和 Predicate 的引用）的目標只列參照（{@link ExpansionReference}）。Lifecycle 的內容（`lifecycles[]`）和定義沿依賴遞移展開（D362）在
 * W-03h3；範圍內節點指向範圍外的關係目標（例如 Scenario 另外示範別的 Feature 的 Rule）也只列參照。Scenario 引用的範例資料另外列在
 * `fixtures`（D91、D93）。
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

/** 只列參照的節點：`relations` 是哪些關係或結構性引用帶到它，`from` 是持有那些引用的範圍內節點。引用的是內嵌元素（公式、欄位…）時列持有它的資源。 */
export type ExpansionReference = Readonly<{ id: string; kind: string; relations: readonly string[]; from: readonly string[] }>

/** 動機 Story（18 §2 第 1 步）：`motivates` 是它指向的範圍內（或只列參照）的 Feature。 */
export type ExpandedStory = Readonly<{ id: string; motivates: readonly string[] }>

/** 範圍內 Scenario 引用的範例資料（`fixtures` 清單和例子表的值）。 */
export type ExpandedFixture = Readonly<{ id: string; from: readonly string[] }>

export type HandoffExpansion = Readonly<{
	scope: Readonly<{ id: string; kind: HandoffScopeKind }>
	nodes: readonly ExpandedNode[]
	references: readonly ExpansionReference[]
	stories: readonly ExpandedStory[]
	fixtures: readonly ExpandedFixture[]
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
		for (const node of ordered) {
			for (const reference of this.#index.referencesFrom(node.id)) {
				if (reference.container || this.has(reference.target)) continue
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
