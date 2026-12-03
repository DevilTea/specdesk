import type { JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { ResourceCollectionDefinition, ResourceLookup, ResourceValidator } from '../../persistence/file-native'
import {
	checkRelationKinds,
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
 * 每個集合登記內容檢查（`validate`），所以經過儲存引擎的每一次建立和改寫，包括之後的批次寫入（P1-03），都在獨占鎖裡照
 * 11 §2、D250 的寫入錯誤拒絕：先檢查內容本身（`validateSemanticData`），通過之後才讀其他資源判斷關係目標的種類
 * （`checkRelationKinds`）。
 */
export const SEMANTIC_DIRECTORIES: Readonly<Record<SemanticResourceKind, string>> = Object.freeze({
	story: 'semantic/stories',
	feature: 'semantic/features',
	contract: 'semantic/contracts',
	scenario: 'semantic/scenarios',
})

function validatorFor(kind: SemanticResourceKind): ResourceValidator {
	return async ({ id, data, workspace }) => {
		const local = validateSemanticData(kind, id, data)
		if (local.length > 0) throw new SemanticValidationError(`The ${kind} is not valid: ${summary(local)}.`, local)
		if (relationFields(kind, data).every(field => field.targets.length === 0)) return
		const kinds = await checkRelationKinds(kind, data, kindResolver(kind, id, data, workspace))
		if (kinds.length > 0) throw new SemanticValidationError(`The ${kind} has a relation to a target of the wrong kind: ${summary(kinds)}.`, kinds)
	}
}

function summary(diagnostics: readonly Readonly<{ code: string; path: string }>[]): string {
	return diagnostics.slice(0, 3).map(item => `${item.code} at ${item.path || '/'}`).join('; ') + (diagnostics.length > 3 ? `; and ${diagnostics.length - 3} more` : '')
}

/**
 * 依序找：正在寫的這個資源本身（它自己的 ID 和內嵌節點，以寫入的內容為準）→ 每個登記的集合 → 其他 Feature 的 Rule 和其他
 * Contract 的 Clause。都找不到就是不存在（D110）。已軟刪除的資源和它內嵌的節點仍然算存在。
 *
 * 第 1 階段還沒有衍生索引（P1-04），內嵌節點要掃過所有 Feature 和 Contract；只有在目標不是任何集合的資源時才掃，一次寫入
 * 最多掃一次。讀不懂的檔案（繞過服務的修改）不擋這次寫入：集合裡有那個檔名就算那個種類；讀不懂的 Feature、Contract 略過，
 * 它的內嵌節點當成不存在，由 validate 標出（D110）。
 */
export function kindResolver(kind: SemanticResourceKind, id: string, data: JsonObject, workspace: ResourceLookup): NodeKindResolver {
	const own = new Map<string, string>([[id, kind], ...embeddedNodes(kind, data).map(node => [node.id, node.kind] as const)])
	const resources = new Map<string, ReadonlySet<string>>()
	let embedded: Map<string, string> | undefined
	return async (target) => {
		const mine = own.get(target)
		if (mine !== undefined) return mine
		for (const candidate of workspace.kinds) {
			let ids = resources.get(candidate)
			if (!ids) resources.set(candidate, ids = new Set(await workspace.ids(candidate)))
			if (ids.has(target)) return candidate
		}
		embedded ??= await embeddedIndex(workspace, id)
		return embedded.get(target)
	}
}

async function embeddedIndex(workspace: ResourceLookup, skip: string): Promise<Map<string, string>> {
	const index = new Map<string, string>()
	for (const owner of ['feature', 'contract'] as const) {
		if (!workspace.kinds.includes(owner)) continue
		for (const ownerId of await workspace.ids(owner)) {
			if (ownerId === skip) continue
			let resource: Awaited<ReturnType<ResourceLookup['read']>>
			try { resource = await workspace.read(owner, ownerId) }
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

export const SEMANTIC_COLLECTIONS: readonly ResourceCollectionDefinition[] = Object.freeze(
	(Object.keys(SEMANTIC_DIRECTORIES) as SemanticResourceKind[]).map(kind => Object.freeze({ kind, directory: SEMANTIC_DIRECTORIES[kind], validate: validatorFor(kind) })),
)
