import type { Diagnostic, JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { ResourceCollectionDefinition, ResourceLookup, ResourceValidator } from '../../persistence/file-native'
import {
	checkRelationKinds,
	EMBEDDED_FIELDS,
	embeddedNodes,
	relationFields,
	SemanticValidationError,
	validateSemanticData,
	type NodeKindResolver,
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
		const collisions = await embeddedCollisions(kind, data, others)
		if (collisions.length > 0) throw new SemanticValidationError(`The ${kind} reuses IDs that already belong to other resources: ${summary(collisions)}.`, collisions, resource)
		if (relationFields(kind, data).every(field => field.targets.length === 0)) return
		const kinds = await checkRelationKinds(kind, data, kindResolver(kind, id, data, others), previous)
		if (kinds.length > 0) throw new SemanticValidationError(`The ${kind} has a relation to a target of the wrong kind: ${summary(kinds)}.`, kinds, resource)
	}
}

function summary(diagnostics: readonly Readonly<{ code: string; path: string }>[]): string {
	return diagnostics.slice(0, 3).map(item => `${item.code} at ${item.path || '/'}`).join('; ') + (diagnostics.length > 3 ? `; and ${diagnostics.length - 3} more` : '')
}

/**
 * 同一個 Workspace 裡、正在寫的這個檔案以外的資源和內嵌節點（包括已軟刪除的）。第 1 階段還沒有衍生索引（P1-04），內嵌節點
 * 要掃過所有 Feature 和 Contract，一次寫入最多掃一次。讀不懂的檔案（繞過服務的修改）不擋這次寫入：集合裡有那個檔名就算那個
 * 種類；讀不懂的 Feature、Contract 略過，它的內嵌節點當成不存在，由 validate 標出（D110）。
 */
class WorkspaceIndex {
	private readonly resources = new Map<string, ReadonlySet<string>>()
	private embedded: Map<string, string> | undefined

	constructor(private readonly workspace: ResourceLookup, private readonly ownId: string) {}

	/** 這個 ID 在其他地方是哪一種資源或內嵌節點；正在寫的這個檔案本身不算。 */
	async kindOf(target: string): Promise<string | undefined> {
		if (target === this.ownId) return undefined
		for (const candidate of this.workspace.kinds) {
			let ids = this.resources.get(candidate)
			if (!ids) this.resources.set(candidate, ids = new Set(await this.workspace.ids(candidate)))
			if (ids.has(target)) return candidate
		}
		this.embedded ??= await this.embeddedIndex()
		return this.embedded.get(target)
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

/** 內嵌節點的 ID 已經是其他資源或其他檔案裡內嵌節點的 ID（跨檔案的其他重複是 validate 的檢查，P1-04）。 */
async function embeddedCollisions(kind: SemanticResourceKind, data: JsonObject, others: WorkspaceIndex): Promise<readonly Diagnostic[]> {
	const field = EMBEDDED_FIELDS[kind]
	const found: Diagnostic[] = []
	for (const [index, node] of embeddedNodes(kind, data).entries()) {
		const existing = await others.kindOf(node.id)
		if (existing !== undefined) found.push({ code: 'semantic.duplicate_node_id', path: `/${field}/${index}/id`, message: `${node.id} is already the ID of a ${existing}; embedded node IDs are assigned by the tool (D57, D134).` })
	}
	return found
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
