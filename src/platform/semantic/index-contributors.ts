import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer } from '../../domain/validation'
import type { ContributedResource, DerivedIndex, IndexContributor, IndexedResource, ValidationContext, ValidationDiagnostic, ValidationLevel } from '../derived-index/index'
import type { ResourceRevision } from '../../application/dto/revisions'
import { FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from './collections'
import { validateDecisionTable, type DecisionTable } from './decision-table'
import { checkDecisionTable, NO_LIFECYCLES, type DecisionTableFindingLevel, type LifecycleDomainResolver } from './decision-table-check'
import { validateLifecycleData } from './lifecycle'
import { lifecycleDomainResolver, lifecycleModelRefusals } from './lifecycle-check'
import type { SemanticSource } from './nodes'
import { EMBEDDED_FIELDS, embeddedNodes, LIFECYCLE_RESOURCE_KIND, relationFields, SCENARIO_FIXTURES_FIELD, scenarioFixtureRefs, SEMANTIC_RESOURCE_KINDS, validateSemanticData, type SemanticResourceKind } from './schema'

/** Scenario 的 `fixtures` 允許的目標種類：範例資料（P1-08）。 */
const SCENARIO_FIXTURE_TARGET_KINDS: readonly string[] = Object.freeze([FIXTURE_RESOURCE_KIND])

/**
 * 語意節點的四個集合怎麼進衍生索引（P1-04；`src/platform/derived-index/index.ts`）：
 *
 * - **節點**：資源本身，加上 Feature 的 Rule、Contract 的 Clause（包括已軟刪除的，D252）。
 * - **關聯**（21 §3）：Story 的 `motivates`、Scenario 的 `demonstrates`、Contract 和 Clause 的 `constrains`，允許的目標種類照
 *   `schema.ts` 的 `RELATION_TARGET_KINDS`（11 §2）。Clause 的 `constrains` 的來源是那個 Clause。
 * - **結構性引用**（21 §2）：Rule、Clause 的決策表條件 → Lifecycle（`decisionTable.lifecycle`）。Lifecycle 本身、member 和狀態
 *   名稱的兩層解析由這裡的檢查做（`resolvedBy: 'contributor'`），驗證不另外報目標不存在。Scenario 的 `fixtures` → 範例資料
 *   （P1-08，D91），允許的種類是 `fixture`，由驗證照 D110、D257 檢查。
 * - **schema**：`validateSemanticData`（寫入時的同一份檢查），只有繞過服務的檔案才會有；內容不合法時節點和引用照樣盡量取出，
 *   引用只收 UUIDv7 的目標（不合法的 ID 已經在 schema 診斷裡）。
 * - **檢查**：決策表的檢查器（`decision-table-check.ts`），等級對應 D110、D241：`missing_target` → error，`deleted_target` →
 *   warning，`advisory` → advisory；已軟刪除的 Rule、Clause 只留 D110 的兩種（建議性診斷和讀取一樣排除已刪除的節點，D252），
 *   而且 `missing_target` 降成 warning（21 §4〔共識：D257〕）。
 *   表格本身不合法的已經在 schema 診斷裡，不重複分析。
 *
 * **接下來要接上的地方**：P1-05 的 `{{ref:<ID>}}`（statement → Rule、Clause）、P1-18 的 `anchors`（→ Lifecycle，兩層解析）、
 * P1-21 的 `eventPath`（Scenario → Lifecycle）、`derivedFrom`（→ 主題，P1-09）都在 {@link extract} 多取出一種引用；Lifecycle
 * 的 domain 由 P1-17 透過 `ValidationContext.lifecycles` 提供。
 */

const LEVELS: Readonly<Record<DecisionTableFindingLevel, ValidationLevel>> = Object.freeze({ invalid: 'error', missing_target: 'error', deleted_target: 'warning', advisory: 'advisory' })

function extract(kind: SemanticResourceKind, resource: IndexedResource): ContributedResource {
	const data = resource.data
	const diagnostics = validateSemanticData(kind, resource.id, data)
	const field = EMBEDDED_FIELDS[kind]
	const list = field && Array.isArray(data[field]) ? data[field] as unknown[] : []
	const nodes = embeddedNodes(kind, data).filter(node => isUuidV7(node.id)).map(node => ({ id: node.id, kind: node.kind, deleted: node.deleted, pointer: `/${field}/${list.findIndex(item => isRecord(item) && item.id === node.id)}` }))
	const references: ContributedResource['references'][number][] = []
	for (const relation of relationFields(kind, data)) {
		const source = relation.node === '' || !isUuidV7(relation.node) ? resource.id : relation.node
		for (const [index, target] of relation.targets.entries()) {
			if (isUuidV7(target)) references.push({ source, path: jsonPointer(relation.path, index), relation: relation.relation, category: 'relation', target, allowed: relation.allowed })
		}
	}
	for (const [position, item] of list.entries()) {
		if (!isRecord(item) || !isRecord(item.decisionTable) || !Array.isArray(item.decisionTable.conditions)) continue
		const source = isUuidV7(item.id) ? item.id : resource.id
		for (const [index, condition] of item.decisionTable.conditions.entries()) {
			if (isRecord(condition) && isUuidV7(condition.lifecycleId))
				references.push({ source, path: `/${field}/${position}/decisionTable/conditions/${index}/lifecycleId`, relation: 'decisionTable.lifecycle', category: 'structural', target: condition.lifecycleId, resolvedBy: 'contributor' })
		}
	}
	// Scenario 引用的範例資料（P1-08，D91）：結構性引用（21 §2），目標的存在、種類和軟刪除由 validate 照 D110、D257 判斷。
	if (kind === 'scenario') {
		for (const [index, target] of scenarioFixtureRefs(data).entries()) {
			if (isUuidV7(target)) references.push({ source: resource.id, path: `/${SCENARIO_FIXTURES_FIELD}/${index}`, relation: SCENARIO_FIXTURES_FIELD, category: 'structural', target, allowed: SCENARIO_FIXTURE_TARGET_KINDS })
		}
	}
	return { diagnostics, nodes, references }
}

async function check(kind: SemanticResourceKind, resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]> {
	const field = EMBEDDED_FIELDS[kind]
	if (!field || !Array.isArray(resource.data[field])) return []
	const lifecycles = context.lifecycles?.(index) ?? NO_LIFECYCLES
	const found: ValidationDiagnostic[] = []
	for (const [position, item] of (resource.data[field] as unknown[]).entries()) {
		if (!isRecord(item) || !Object.hasOwn(item, 'decisionTable')) continue
		const at = `/${field}/${position}/decisionTable`
		// 表格本身不合法的已經在 schema 診斷裡（`validateSemanticData`）。
		if (validateDecisionTable(item.decisionTable, at).length > 0) continue
		const deleted = item.deleted === true || resource.deleted
		const checked = await checkDecisionTable(item.decisionTable as DecisionTable, lifecycles, at)
		for (const finding of checked.findings) {
			if (deleted && finding.level === 'advisory') continue
			const { level, ...diagnostic } = finding
			// 已軟刪除的 Rule、Clause 持有的引用指向不存在的目標只警告（21 §4〔共識：D257〕，結構性引用同樣適用）。
			const mapped = deleted && level === 'missing_target' ? 'warning' : LEVELS[level]
			found.push({ ...diagnostic, level: mapped, file: resource.file, ...(typeof item.id === 'string' ? { node: item.id } : {}) })
		}
	}
	return found
}

/** 語意節點的四個集合（`story`、`feature`、`contract`、`scenario`）。 */
export const SEMANTIC_INDEX_CONTRIBUTORS: readonly IndexContributor[] = Object.freeze(SEMANTIC_RESOURCE_KINDS.map(kind => Object.freeze({
	kind,
	directory: SEMANTIC_DIRECTORIES[kind],
	embeds: EMBEDDED_FIELDS[kind] !== undefined,
	extract: (resource: IndexedResource) => extract(kind, resource),
	...(EMBEDDED_FIELDS[kind] ? { check: (resource: IndexedResource, index: DerivedIndex, context: ValidationContext) => check(kind, resource, index, context) } : {}),
})))

/**
 * Lifecycle 的集合（P1-17，`semantic/lifecycles/<id>.json`）：資源本身是節點，目前沒有往外的引用。schema 是寫入時的同一份檢查
 * （`validateLifecycleData` 和 merifold `define()` 的 error，`lifecycle-check.ts`），只有繞過服務的檔案才會有；超過檢查預算的
 * `define()` 和 assertion 是建議性的結果，不在這裡（D241）。
 */
export const LIFECYCLE_INDEX_CONTRIBUTOR: IndexContributor = Object.freeze({
	kind: LIFECYCLE_RESOURCE_KIND,
	directory: LIFECYCLE_DIRECTORY,
	extract: (resource: IndexedResource): ContributedResource => {
		const local = validateLifecycleData(resource.data)
		return { diagnostics: local.length > 0 ? local : lifecycleModelRefusals(resource.data.model), nodes: [], references: [] }
	},
})

/** 衍生索引裡的資源當成讀取的來源（只讀得到讀得懂的資源；`revision` 不需要，留空）。 */
function indexSource(index: DerivedIndex): SemanticSource {
	return Object.freeze({
		collection: (kind: string) => {
			const resources = new Map(index.resources.filter(resource => resource.kind === kind).map(resource => [resource.id, { id: resource.id, deleted: resource.deleted, data: resource.data, revision: '' as ResourceRevision }]))
			return Object.freeze({
				read: async (id: string) => resources.get(id),
				list: async (options?: Readonly<{ includeDeleted?: boolean }>) => [...resources.values()].filter(resource => options?.includeDeleted === true || !resource.deleted),
				ids: async () => [...resources.keys()].sort(),
			})
		},
	})
}

/**
 * 決策表條件引用 Lifecycle 時的 domain，從衍生索引裡的 Lifecycle 解析（P1-17 的 `lifecycleDomainResolver`：兩層解析、D256 的
 * member 路徑、已軟刪除的 Lifecycle 照樣解析並標 `deleted`）。讀不懂的 Lifecycle 檔案算不存在（D110），本身另有 error。
 */
export function indexLifecycleResolver(index: DerivedIndex): LifecycleDomainResolver {
	// 每份索引一個解析器（每個 Lifecycle 只解析一次），不必每個 Feature、Contract 各建一個。
	let resolver = resolvers.get(index)
	if (!resolver) resolvers.set(index, resolver = lifecycleDomainResolver(indexSource(index)))
	return resolver
}
const resolvers = new WeakMap<DerivedIndex, LifecycleDomainResolver>()
