import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer } from '../../domain/validation'
import type { ContributedResource, DerivedIndex, IndexContributor, IndexedResource, ValidationContext, ValidationDiagnostic, ValidationLevel } from '../derived-index/index'
import type { ResourceRevision } from '../../application/dto/revisions'
import { FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { anchorFindingsIn, ANCHOR_RELATION, conditionEventFindings } from './anchors'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from './collections'
import { validateDecisionTable, type DecisionTable } from './decision-table'
import { checkDecisionTable, NO_LIFECYCLES, type DecisionTableFindingLevel, type LifecycleDomainResolver } from './decision-table-check'
import { eventPathOf, replayEventPath, type EventPathLifecycle, type EventPathReplay } from './event-path'
import { validateLifecycleData } from './lifecycle'
import { checkLifecycle, lifecycleDomainResolver, lifecycleModelRefusals } from './lifecycle-check'
import type { SemanticSource } from './nodes'
import { DERIVED_FROM_FIELD, DERIVED_FROM_TARGET_KINDS, derivedFromRefs, EMBEDDED_FIELDS, LIFECYCLE_RESOURCE_KIND, relationFields, SCENARIO_FIXTURES_FIELD, scenarioFixtureRefs, SEMANTIC_RESOURCE_KINDS, validateSemanticData, type SemanticResourceKind } from './schema'
import { TEXT_REF_RELATION, TEXT_REF_TARGET_KINDS, textRefIds } from './text-refs'

/** Scenario 的 `fixtures` 允許的目標種類：範例資料（P1-08）。 */
const SCENARIO_FIXTURE_TARGET_KINDS: readonly string[] = Object.freeze([FIXTURE_RESOURCE_KIND])

/**
 * 語意節點的四個集合怎麼進衍生索引（P1-04；`src/platform/derived-index/index.ts`）：
 *
 * - **節點**：資源本身，加上 Feature 的 Rule、Contract 的 Clause（包括已軟刪除的，D252）。
 * - **關聯**（21 §3）：Story 的 `motivates`、Scenario 的 `demonstrates`、Contract 和 Clause 的 `constrains`，允許的目標種類照
 *   `schema.ts` 的 `RELATION_TARGET_KINDS`（11 §2）。Clause 的 `constrains` 的來源是那個 Clause。
 * - **結構性引用**（21 §2）：Rule、Clause 的決策表條件 → Lifecycle（`decisionTable.lifecycle`）；Scenario 的 `eventPath` → Lifecycle
 *   （`eventPath.lifecycle`，P1-21）。Lifecycle 本身、member、狀態和事件名稱的兩層解析由這裡的檢查做（`resolvedBy: 'contributor'`），
 *   驗證不另外報目標不存在。Scenario 的 `fixtures` → 範例資料（P1-08，D91），允許的種類是 `fixture`，由驗證照 D110、D257 檢查。
 *   Rule、Clause 的 statement 裡的 `{{ref:<ID>}}` → Rule、Clause（P1-05，`statement.ref`，`text-refs.ts`），由驗證照 D110、D257 檢查。
 * - **錨點**（P1-18，`anchors.ts`）：Rule、Clause 的 `anchors` → Lifecycle（`anchors.lifecycle`，結構性引用），兩層解析和 D257 的降級
 *   在 Feature、Contract 的檢查裡；Lifecycle 的檢查列出沒有 condition Rule 的條件事件（D232，建議性診斷），它要讀引用它的 Rule、
 *   Clause，所以 Lifecycle 的 contributor 標 `checksReferrers`。
 * - **`eventPath` 的重放**（P1-21，`event-path.ts`）：D110 的診斷加上重放走不通、沒有完成的建議性診斷；重放成功的 Scenario 在
 *   {@link checkedScenarioCells} 給出「經過檢查」的格子。
 * - **schema**：`validateSemanticData`（寫入時的同一份檢查），只有繞過服務的檔案才會有；內容不合法時節點和引用照樣盡量取出，
 *   引用只收 UUIDv7 的目標（不合法的 ID 已經在 schema 診斷裡）。
 * - **檢查**：決策表的檢查器（`decision-table-check.ts`），等級對應 D110、D241：`missing_target` → error，`deleted_target` →
 *   warning，`advisory` → advisory；已軟刪除的 Rule、Clause 只留 D110 的兩種（建議性診斷和讀取一樣排除已刪除的節點，D252），
 *   而且 `missing_target` 降成 warning（21 §4〔共識：D257〕）。
 *   表格本身不合法的已經在 schema 診斷裡，不重複分析。
 *
 * **接下來要接上的地方**：`derivedFrom`（→ 主題，P1-09）在 {@link extract} 多取出一種引用；Lifecycle
 * 的 domain 由 P1-17 透過 `ValidationContext.lifecycles` 提供。
 */

const LEVELS: Readonly<Record<DecisionTableFindingLevel, ValidationLevel>> = Object.freeze({ invalid: 'error', missing_target: 'error', deleted_target: 'warning', advisory: 'advisory' })

function extract(kind: SemanticResourceKind, resource: IndexedResource): ContributedResource {
	const data = resource.data
	const diagnostics = validateSemanticData(kind, resource.id, data)
	const field = EMBEDDED_FIELDS[kind]
	const list = field && Array.isArray(data[field]) ? data[field] as unknown[] : []
	// 每一份各自的位置：繞過服務的檔案裡同一個 ID 出現兩次時（D255），第二份的內容也要讀得到（P1-13 的 diff 以節點內容比對）。
	const nodeKind = kind === 'feature' ? 'rule' : 'clause'
	const nodes = list.flatMap((item, position) => isRecord(item) && isUuidV7(item.id) ? [{ id: item.id, kind: nodeKind, deleted: item.deleted === true, pointer: `/${field}/${position}` }] : [])
	const references: ContributedResource['references'][number][] = []
	for (const relation of relationFields(kind, data)) {
		const source = relation.node === '' || !isUuidV7(relation.node) ? resource.id : relation.node
		for (const [index, target] of relation.targets.entries()) {
			if (isUuidV7(target)) references.push({ source, path: jsonPointer(relation.path, index), relation: relation.relation, category: 'relation', target, allowed: relation.allowed })
		}
	}
	// Scenario 的 `eventPath` → Lifecycle（P1-21，21 §2）：Lifecycle 本身和事件名稱的兩層解析在 {@link checkEventPath}。
	if (kind === 'scenario' && isRecord(data.eventPath) && isUuidV7(data.eventPath.lifecycleId))
		references.push({ source: resource.id, path: '/eventPath/lifecycleId', relation: 'eventPath.lifecycle', category: 'structural', target: data.eventPath.lifecycleId, resolvedBy: 'contributor' })
	for (const [position, item] of list.entries()) {
		if (!isRecord(item) || !isRecord(item.decisionTable) || !Array.isArray(item.decisionTable.conditions)) continue
		const source = isUuidV7(item.id) ? item.id : resource.id
		for (const [index, condition] of item.decisionTable.conditions.entries()) {
			if (isRecord(condition) && isUuidV7(condition.lifecycleId))
				references.push({ source, path: `/${field}/${position}/decisionTable/conditions/${index}/lifecycleId`, relation: 'decisionTable.lifecycle', category: 'structural', target: condition.lifecycleId, resolvedBy: 'contributor' })
		}
	}
	// Rule、Clause 的 statement 裡的 `{{ref:<內部 ID>}}`（P1-05，21 §2〔共識：D243、D250〕，`text-refs.ts`）：每個不同的目標一筆
	// 結構性引用，目標的存在、種類（Rule、Clause）和軟刪除由 validate 照 D110、D257 判斷。
	for (const [position, item] of list.entries()) {
		if (!isRecord(item) || typeof item.statement !== 'string') continue
		const source = isUuidV7(item.id) ? item.id : resource.id
		for (const target of textRefIds(item.statement))
			references.push({ source, path: `/${field}/${position}/statement`, relation: TEXT_REF_RELATION, category: 'structural', target, allowed: TEXT_REF_TARGET_KINDS })
	}
	// Rule、Clause 的 `anchors` → Lifecycle（P1-18，21 §2）：Lifecycle 本身和事件、狀態名稱的兩層解析在 `anchors.ts` 的 `anchorFindingsIn`。
	for (const [position, item] of list.entries()) {
		if (!isRecord(item) || !Array.isArray(item.anchors)) continue
		const source = isUuidV7(item.id) ? item.id : resource.id
		for (const [index, anchor] of item.anchors.entries()) {
			if (isRecord(anchor) && isUuidV7(anchor.lifecycleId))
				references.push({ source, path: `/${field}/${position}/anchors/${index}/lifecycleId`, relation: ANCHOR_RELATION, category: 'structural', target: anchor.lifecycleId, resolvedBy: 'contributor' })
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
	// 錨點的兩層解析（P1-18，`anchors.ts`；D110、D257）。
	found.push(...anchorFindingsIn(resource, field, index))
	return found
}

/** 索引裡的 Lifecycle（讀不懂的檔案不在 `resources` 裡，算不存在，D110）。每份索引建一次。 */
function indexedLifecycle(index: DerivedIndex, id: string): EventPathLifecycle {
	let map = lifecycleMaps.get(index)
	if (!map) lifecycleMaps.set(index, map = new Map(index.resources.filter(resource => resource.kind === LIFECYCLE_RESOURCE_KIND).map(resource => [resource.id, resource])))
	const found = map.get(id)
	return found ? { deleted: found.deleted, model: found.data.model } : undefined
}
const lifecycleMaps = new WeakMap<DerivedIndex, ReadonlyMap<string, IndexedResource>>()

/** 一個 Scenario 的 `eventPath` 在這份索引上的重放（沒有寫或格式不合法時是 `undefined`；格式錯誤已經在 schema 診斷裡）。 */
function replayIn(index: DerivedIndex, resource: IndexedResource): EventPathReplay | undefined {
	const eventPath = eventPathOf(resource.data)
	return eventPath && replayEventPath(eventPath, indexedLifecycle(index, eventPath.lifecycleId), { scenarioDeleted: resource.deleted })
}

/**
 * Scenario 的 `eventPath`（P1-21，`event-path.ts`）：D110 的兩層解析和重放的結果，等級已經是 `validate` 的用詞；已軟刪除的
 * Scenario 只留 D110 的兩種、`error` 降成 `warning`（21 §4〔共識：D257〕），建議性診斷不列（和決策表一致，D252），都在
 * `replayEventPath` 裡套用，讀取拿到同一份結果。
 */
async function checkEventPath(resource: IndexedResource, index: DerivedIndex): Promise<readonly ValidationDiagnostic[]> {
	const replay = replayIn(index, resource)
	if (!replay) return []
	return replay.findings.map(finding => ({ ...finding, file: resource.file, node: resource.id, target: replay.lifecycleId }))
}

/** 語意節點的四個集合（`story`、`feature`、`contract`、`scenario`）。 */
export const SEMANTIC_INDEX_CONTRIBUTORS: readonly IndexContributor[] = Object.freeze(SEMANTIC_RESOURCE_KINDS.map(kind => Object.freeze({
	kind,
	directory: SEMANTIC_DIRECTORIES[kind],
	embeds: EMBEDDED_FIELDS[kind] !== undefined,
	extract: (resource: IndexedResource) => extract(kind, resource),
	...(EMBEDDED_FIELDS[kind] ? { check: (resource: IndexedResource, index: DerivedIndex, context: ValidationContext) => check(kind, resource, index, context) } : {}),
	...(kind === 'scenario' ? { check: (resource: IndexedResource, index: DerivedIndex) => checkEventPath(resource, index) } : {}),
})))

/**
 * 追溯矩陣 Scenario 格的「經過檢查」（11 §6〔共識：D250〕；給 P1-15 的覆蓋計算和 P1-26 的矩陣）：帶 `eventPath` 的 Scenario 重放
 * 成功（`checked`：`walked`，而且 Lifecycle 沒有軟刪除），標在它 `demonstrates` 的每一個 Rule、Clause 上（矩陣一列是一條 Rule 或
 * Clause，11 §6）。
 * - 已軟刪除的 Scenario 不標；目標已軟刪除（Rule、Clause 本身或所在的資源）、不存在或不是 Rule、Clause（Feature、Contract 不是矩陣
 *   的列）的不列。
 * - 依 Scenario 檔案、`demonstrates` 的順序排列；同一個節點有重複的 ID（D255）時，只要有一份沒有刪除的 Rule、Clause 就列一次。
 * 「經過檢查」不改變測試依據覆蓋算不算通過（11 §6、21 §2）。
 */
export type CheckedScenarioCell = Readonly<{ nodeId: string; nodeKind: 'rule' | 'clause'; scenarioId: string; lifecycleId: string }>

export function checkedScenarioCells(index: DerivedIndex): readonly CheckedScenarioCell[] {
	const cells: CheckedScenarioCell[] = []
	for (const resource of index.resources) {
		if (resource.kind !== 'scenario' || resource.deleted) continue
		const replay = replayIn(index, resource)
		if (!replay?.checked) continue
		const targets = Array.isArray(resource.data.demonstrates) ? resource.data.demonstrates : []
		for (const target of new Set(targets.filter((item): item is string => typeof item === 'string'))) {
			const node = index.resolve(target).find(item => !item.deleted && (item.kind === 'rule' || item.kind === 'clause'))
			if (node) cells.push({ nodeId: target, nodeKind: node.kind as 'rule' | 'clause', scenarioId: resource.id, lifecycleId: replay.lifecycleId })
		}
	}
	return cells
}

/**
 * Lifecycle 的集合（P1-17，`semantic/lifecycles/<id>.json`）：資源本身是節點，目前沒有往外的引用。schema 是寫入時的同一份檢查
 * （`validateLifecycleData` 和 merifold `define()` 的 error，`lifecycle-check.ts`），只有繞過服務的檔案才會有；超過檢查預算的
 * `define()` 和 assertion 是建議性的結果，不在 schema 裡（D241）。檢查列出沒有 condition Rule 的條件事件（P1-18，`anchors.ts`），
 * 以及 `checkLifecycle` 的建議性診斷：`define()` 的 warning、assertion 的 FAIL、「檢查沒有完成」和整合層的 lint（P1-19；24 §1：
 * `validate` 包含 Lifecycle 的全部檢查），每一筆帶 `kind`（D265、D276）。已軟刪除的 Lifecycle 不列建議性診斷（和決策表一致，D252）。
 */
export const LIFECYCLE_INDEX_CONTRIBUTOR: IndexContributor = Object.freeze({
	kind: LIFECYCLE_RESOURCE_KIND,
	directory: LIFECYCLE_DIRECTORY,
	extract: (resource: IndexedResource): ContributedResource => {
		const local = validateLifecycleData(resource.data)
		// 外殼的 `derivedFrom` → 主題（P1-09，11 §7.3〔推得：D250〕）：關係，目標的存在、種類和軟刪除由 validate 照 D110、D257 判斷；Impact 不沿它擴散（D147）。
		const references = derivedFromRefs(resource.data).flatMap((target, index) => isUuidV7(target) ? [{ source: resource.id, path: `/${DERIVED_FROM_FIELD}/${index}`, relation: DERIVED_FROM_FIELD, category: 'relation' as const, target, allowed: DERIVED_FROM_TARGET_KINDS }] : [])
		return { diagnostics: local.length > 0 ? local : lifecycleModelRefusals(resource.data.model), nodes: [], references }
	},
	// 條件事件沒有 condition Rule（P1-18，11 §7.3、§7.4，D232、D241）：要看錨定它的 Rule、Clause。
	checksReferrers: true,
	check: async (resource: IndexedResource, index: DerivedIndex) => [...conditionEventFindings(resource, index), ...lifecycleCheckFindings(resource)],
})

/** 一份 Lifecycle 的建議性檢查結果，換成 `validate` 的診斷（外殼或模型本身不合法的已經在 schema 診斷裡）。 */
function lifecycleCheckFindings(resource: IndexedResource): readonly ValidationDiagnostic[] {
	if (resource.deleted) return []
	return checkLifecycle(resource.data).findings
		.filter(finding => finding.level === 'advisory')
		.map(finding => ({ ...finding, level: 'advisory' as const, file: resource.file, node: resource.id }))
}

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
