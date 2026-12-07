import type { Diagnostic, JsonObject } from '../../domain/validation'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { PersistenceError } from '../../persistence/errors'
import type { ResourceCollectionDefinition, ResourceLookup, ResourceValidator } from '../../persistence/file-native'
import { validateLifecycleData } from './lifecycle'
import { lifecycleModelRefusals, type LifecycleLimits } from './lifecycle-check'
import {
	checkRelationKinds,
	DERIVED_FROM_FIELD,
	DERIVED_FROM_TARGET_KINDS,
	derivedFromRefs,
	EMBEDDED_FIELDS,
	embeddedNodes,
	LIFECYCLE_RESOURCE_KIND,
	relationFields,
	SemanticValidationError,
	validateSemanticData,
	type NodeKindResolver,
	type PreviousRelations,
	type SemanticResourceKind,
} from './schema'

/**
 * 語意節點在儲存引擎裡的集合（20 §2：`semantic/stories`、`features`、`contracts`、`scenarios`，每個節點一個檔案、檔名是內部
 * ID）。分類是 `semantic`（`src/platform/change-sets/categories.ts`）。
 *
 * 每個集合登記內容檢查（`validate`），所以經過儲存引擎的每一次建立和改寫，包括批次寫入（P1-03，`batch.ts`），都在獨占鎖裡照
 * 11 §2、D250 的寫入錯誤拒絕：先檢查內容本身（`validateSemanticData`），通過之後才讀其他資源，判斷關係目標的種類
 * （`checkRelationKinds`），並確認內嵌節點的 ID 沒有和其他資源或其他檔案裡的內嵌節點重複。
 *
 * 這一層擋得住格式和重複，擋不住「ID 是呼叫端自己挑的」：內嵌 ID 由工具配發（D134）是 `nodes.ts` 做的，所以寫入語意節點的
 * 程式（包括 P1-03 的批次寫入工具）一律要經過 `nodes.ts`，不能直接把呼叫端的內容交給儲存引擎。
 */
export const SEMANTIC_DIRECTORIES: Readonly<Record<SemanticResourceKind, string>> = Object.freeze({
	story: 'semantic/stories',
	feature: 'semantic/features',
	contract: 'semantic/contracts',
	scenario: 'semantic/scenarios',
})

function validatorFor(kind: SemanticResourceKind): ResourceValidator {
	return async ({ id, data, previous, workspace }) => {
		const resource = { kind, id }
		const local = validateSemanticData(kind, id, data)
		if (local.length > 0) throw new SemanticValidationError(`The ${kind} is not valid: ${summary(local)}.`, local, resource)
		const others = new WorkspaceIndex(workspace, id)
		// 新建的資源：ID 不能已經是別的檔案裡內嵌節點的 ID（其他資源的檔名由儲存引擎檢查）。
		const embeddedKind = previous === undefined ? await others.embeddedKind(id) : undefined
		if (embeddedKind !== undefined) throw new SemanticValidationError(`The ${kind} ID ${id} is already the ID of a ${embeddedKind}.`, [{ code: 'semantic.duplicate_node_id', path: '', message: `${id} is already the ID of a ${embeddedKind} elsewhere; IDs are assigned by the tool (D57, D134).` }], resource)
		const collisions = await embeddedCollisions(kind, data, previous, others)
		if (collisions.length > 0) throw new SemanticValidationError(`The ${kind} reuses IDs that already belong to other resources: ${summary(collisions)}.`, collisions, resource)
		if (relationFields(kind, data).every(field => field.targets.length === 0)) return
		const kinds = await checkRelationKinds(kind, data, kindResolver(kind, id, data, others), previousRelations(kind, previous, workspace))
		if (kinds.length > 0) throw new SemanticValidationError(`The ${kind} has a relation to a target of the wrong kind: ${summary(kinds)}.`, kinds, resource)
	}
}

function summary(diagnostics: readonly Readonly<{ code: string; path: string }>[]): string {
	return diagnostics.slice(0, 3).map(item => `${item.code} at ${item.path || '/'}`).join('; ') + (diagnostics.length > 3 ? `; and ${diagnostics.length - 3} more` : '')
}

/**
 * 同一個 Workspace 裡、正在寫的這個檔案以外的資源和內嵌節點（包括已軟刪除的）。內嵌節點要掃過所有 Feature 和 Contract，一次寫入
 * 最多掃一次（批次寫入的整批共用一份讀取，`file-native.ts` 的 `lookupUnlocked`）。這裡不用衍生索引（P1-04，
 * `src/platform/derived-index/`）：寫入時看的是「整批寫入之後」的狀態（同一批還沒寫進磁碟的內容），衍生索引從一個已經寫好的
 * Workspace 建出來，不是增量的；要換成索引得先讓它疊上這一批的內容，留到有需要時再做。讀不懂的檔案（繞過服務的修改）不擋這次寫入：集合裡有那個檔名就算那個
 * 種類；讀不懂的 Feature、Contract 略過，它的內嵌節點當成不存在，由 validate 標出（D110）。
 */
class WorkspaceIndex {
	private readonly resources = new Map<string, ReadonlySet<string>>()
	private embedded: Map<string, string> | undefined

	constructor(private readonly workspace: ResourceLookup, private readonly ownId: string) {}

	/** 這個 ID 是不是其他檔案裡的內嵌節點（包括已軟刪除的），是哪一種。 */
	async embeddedKind(target: string): Promise<string | undefined> {
		this.embedded ??= await this.embeddedIndex()
		return this.embedded.get(target)
	}

	/** 這個 ID 在其他地方是哪一種資源或內嵌節點；正在寫的這個檔案本身不算。 */
	async kindOf(target: string): Promise<string | undefined> {
		if (target === this.ownId) return undefined
		for (const candidate of this.workspace.kinds) {
			let ids = this.resources.get(candidate)
			if (!ids) this.resources.set(candidate, ids = new Set(await this.workspace.ids(candidate)))
			if (ids.has(target)) return candidate
		}
		this.embedded ??= await this.embeddedIndex()
		const embedded = this.embedded.get(target)
		if (embedded !== undefined) return embedded
		// Asset 不是登記的集合（20 §8 固定的版面），另外問：指向 Asset 的關係也要判斷得出種類不對（11 §2，P1-09 review）。
		return await this.workspace.isAsset(target) ? ASSET_RESOURCE_KIND : undefined
	}

	private async embeddedIndex(): Promise<Map<string, string>> {
		const index = new Map<string, string>()
		for (const owner of ['feature', 'contract'] as const) {
			if (!this.workspace.kinds.includes(owner)) continue
			for (const ownerId of await this.workspace.ids(owner)) {
				// 正在寫的檔案以寫入的內容為準：磁碟上的舊版本裡有、這次拿掉的節點不算存在。
				if (ownerId === this.ownId) continue
				let resource: Awaited<ReturnType<ResourceLookup['read']>>
				try { resource = await this.workspace.read(owner, ownerId) }
				catch (error) {
					if (error instanceof PersistenceError) continue
					throw error
				}
				for (const node of resource ? embeddedNodes(owner, resource.data) : []) {
					if (!index.has(node.id)) index.set(node.id, node.kind)
				}
			}
		}
		return index
	}
}

/**
 * 這次寫入**新加進來**的內嵌節點 ID 已經是其他資源或其他檔案裡內嵌節點的 ID。改寫前就在這個檔案裡的 ID 不算新加：兩個檔案已經
 * 有同一個 ID（例如兩個變更集各自搬了同一條 Rule，先後 merge 和同步）時，照 20 §7 由 validate 產生診斷、擋 merge，兩個檔案都
 * 照樣寫得進去，才能從其中一個拿掉那一份（11 §2、D255）。
 */
async function embeddedCollisions(kind: SemanticResourceKind, data: JsonObject, previous: JsonObject | undefined, others: WorkspaceIndex): Promise<readonly Diagnostic[]> {
	const field = EMBEDDED_FIELDS[kind]
	const found: Diagnostic[] = []
	const before = new Set(previous ? embeddedNodes(kind, previous).map(node => node.id) : [])
	for (const [index, node] of embeddedNodes(kind, data).entries()) {
		if (before.has(node.id)) continue
		const existing = await others.kindOf(node.id)
		if (existing !== undefined) found.push({ code: 'semantic.duplicate_node_id', path: `/${field}/${index}/id`, message: `${node.id} is already the ID of a ${existing}; embedded node IDs are assigned by the tool (D57, D134).` })
	}
	return found
}

/**
 * 每組關係在這次寫入之前的目標，以節點判斷（11 §2〔推得：D110、D250〕）：資源本身的關係和留在原檔案的 Clause 看 `previous`；
 * 這次搬進來的 Clause 看它在其他 Contract 裡存著的版本（搬家不讓原本的關係變成「新加的」）。讀不懂的檔案略過。
 */
function previousRelations(kind: SemanticResourceKind, previous: JsonObject | undefined, workspace: ResourceLookup): PreviousRelations {
	const key = (node: string, relation: string) => `${node}\0${relation}`
	const own = new Map<string, ReadonlySet<string>>()
	for (const field of previous ? relationFields(kind, previous) : []) own.set(key(field.node, field.relation), new Set(field.targets))
	const ownNodes = new Set(previous ? embeddedNodes(kind, previous).map(node => node.id) : [])
	let elsewhere: Map<string, Set<string>> | undefined
	return async (field) => {
		const mine = own.get(key(field.node, field.relation))
		if (mine || field.node === '' || ownNodes.has(field.node) || kind !== 'contract') return mine
		elsewhere ??= await storedClauseRelations(workspace)
		return elsewhere.get(field.node)
	}
}

/** 寫入之前存著的每個 Clause 的 `constrains`（同一個 ID 在幾個檔案裡時取聯集）。 */
async function storedClauseRelations(workspace: ResourceLookup): Promise<Map<string, Set<string>>> {
	const result = new Map<string, Set<string>>()
	for (const id of await workspace.ids('contract')) {
		let stored: Awaited<ReturnType<ResourceLookup['stored']>>
		try { stored = await workspace.stored('contract', id) }
		catch (error) {
			if (error instanceof PersistenceError) continue
			throw error
		}
		for (const field of stored ? relationFields('contract', stored.data) : []) {
			if (field.node === '') continue
			let targets = result.get(field.node)
			if (!targets) result.set(field.node, targets = new Set())
			for (const target of field.targets) targets.add(target)
		}
	}
	return result
}

/**
 * 依序找：正在寫的這個資源本身（它自己的 ID 和內嵌節點，以寫入的內容為準，包括已軟刪除的節點）→ 其他資源和內嵌節點。都找不到
 * 就是不存在（D110）。已軟刪除的資源和內嵌節點仍然算存在（D58、D252）。
 */
function kindResolver(kind: SemanticResourceKind, id: string, data: JsonObject, others: WorkspaceIndex): NodeKindResolver {
	const own = new Map<string, string>([[id, kind], ...embeddedNodes(kind, data).map(node => [node.id, node.kind] as const)])
	return async target => own.get(target) ?? await others.kindOf(target)
}

export const SEMANTIC_COLLECTIONS: readonly ResourceCollectionDefinition[] = Object.freeze(
	(Object.keys(SEMANTIC_DIRECTORIES) as SemanticResourceKind[]).map(kind => Object.freeze({ kind, directory: SEMANTIC_DIRECTORIES[kind], validate: validatorFor(kind) })),
)

/** Lifecycle 的集合（P1-17，20 §2：`semantic/lifecycles/<id>.json`），分類也是 `semantic`（D243）。 */
export const LIFECYCLE_DIRECTORY = 'semantic/lifecycles'

/**
 * Lifecycle 的內容檢查（11 §2、§7.2、§7.4）：先檢查內容本身（`lifecycle.ts`：外殼、`model` 裡多出來的欄位、名稱、外殼引用的名稱），
 * 通過之後跑帶預算的 `define()`，error 拒絕寫入；超過預算不拒絕（11 §7.2）。不讀其他資源：引用 Lifecycle 的錨點、決策表條件
 * 照 D110 在讀取和 validate 時處理。`limits` 只給測試換上限。
 *
 * 例外是外殼的 `derivedFrom`（P1-09，11 §7.3〔推得：D250〕）：和語意節點的關係一樣，這次新加的目標存在但不是主題時拒絕（11 §2、
 * D250），原本就有的目標不再檢查；目標不存在、已軟刪除照 D110 只產生診斷。
 */
export function lifecycleValidator(limits?: LifecycleLimits): ResourceValidator {
	return async ({ id, data, previous, workspace }) => {
		const resource = { kind: LIFECYCLE_RESOURCE_KIND, id } as const
		const local = validateLifecycleData(data)
		if (local.length > 0) throw new SemanticValidationError(`The lifecycle is not valid: ${summary(local)}.`, local, resource)
		const refusals = lifecycleModelRefusals(data.model, limits)
		if (refusals.length > 0) throw new SemanticValidationError(`The lifecycle model is not a valid Lifecycle model: ${summary(refusals)}.`, refusals, resource)
		const kept = new Set(previous ? derivedFromRefs(previous) : [])
		const added = derivedFromRefs(data).map((target, index) => ({ target, index })).filter(item => !kept.has(item.target))
		if (added.length === 0) return
		const others = new WorkspaceIndex(workspace, id)
		const kinds: Diagnostic[] = []
		for (const { target, index } of added) {
			// 指向自己時種類就是 Lifecycle（`kindOf` 不算正在寫的檔案本身），和語意節點一樣拒絕。
			const targetKind = target === id ? LIFECYCLE_RESOURCE_KIND : await others.kindOf(target)
			if (targetKind !== undefined && !DERIVED_FROM_TARGET_KINDS.includes(targetKind))
				kinds.push({ code: 'semantic.relation_target_kind', path: `/${DERIVED_FROM_FIELD}/${index}`, message: `derivedFrom from a lifecycle cannot target a ${targetKind} (${target}); it targets ${DERIVED_FROM_TARGET_KINDS.join(', ')} (11 §2, 21 §3).` })
		}
		if (kinds.length > 0) throw new SemanticValidationError(`The lifecycle has a relation to a target of the wrong kind: ${summary(kinds)}.`, kinds, resource)
	}
}

export const LIFECYCLE_COLLECTION: ResourceCollectionDefinition = Object.freeze({ kind: LIFECYCLE_RESOURCE_KIND, directory: LIFECYCLE_DIRECTORY, validate: lifecycleValidator() })
