import { jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import type { ResourceCollectionDefinition, ResourceDocumentDefinition, ResourceLookup, ResourceValidator } from '../../persistence/file-native'
import { CHAPTERS_PATH, CHAPTERS_RESOURCE_KIND, validateChaptersData } from './chapters'
import { lifecycleModelRefusals, type LifecycleLimits } from './lifecycle-check'
import { validateLifecycleElements } from './lifecycle-elements'
import { NAME_SOURCE_KINDS, newNameCollisions, restoredFeatureNameCollisions, restoredNameCollisions } from './names'
import {
	checkRelationKinds,
	DERIVED_FROM_FIELD,
	DERIVED_FROM_TARGET_KINDS,
	derivedFromRefs,
	LIFECYCLE_RESOURCE_KIND,
	relationFields,
	SemanticValidationError,
	validateSemanticData,
	type SemanticResourceKind,
} from './schema'

/**
 * 語意節點在儲存引擎裡的集合（20 §2：`semantic/stories`、`features`、`rules`、`scenarios`，每個節點一個檔案、檔名是內部 ID；D321
 * 之後 Rule 是自己的集合，D336 之後沒有 `contracts`）。分類是 `semantic`（`src/platform/change-sets/categories.ts`）。
 *
 * 每個集合登記內容檢查（`validate`），所以經過儲存引擎的每一次建立和改寫，包括批次寫入（P1-03，`batch.ts`），都在獨占鎖裡照
 * 11 §2、D250 的寫入錯誤拒絕：先檢查內容本身（`validateSemanticData`），通過之後才讀其他資源，判斷這次新加的關係目標的種類
 * （`checkRelationKinds`）。Rule 的 `parent` 是結構性引用，照 D110 不在寫入時檢查（11 §2〔推得：D110、D321〕）。
 *
 * 這一層擋得住格式，擋不住「`rank` 是呼叫端自己挑的」：`rank` 由工具配發（11 §2）是 `nodes.ts`、`batch.ts` 做的，所以寫入語意節點的
 * 程式一律要經過它們，不能直接把呼叫端的內容交給儲存引擎。
 *
 * 名詞（F-02，`semantic/nouns`，分類 `semantic`；20 §2、11 §2〔推得：D243、D321〕）和 Rule 的公式、Predicate（W-03d）另外檢查名稱空間
 * （`names.ts`）：寫入時拒絕新加的重複名稱（D324；Rule 從已刪除的 Feature 搬出來也算新加），復原時拒絕和沒有刪除的定義撞名（D341，
 * `validateRestore`；Feature 的復原也檢查它底下跟著回來的 Rule）。
 */
export const SEMANTIC_DIRECTORIES: Readonly<Record<SemanticResourceKind, string>> = Object.freeze({
	story: 'semantic/stories',
	feature: 'semantic/features',
	rule: 'semantic/rules',
	scenario: 'semantic/scenarios',
	noun: 'semantic/nouns',
})

function validatorFor(kind: SemanticResourceKind): ResourceValidator {
	return async ({ id, data, previous, workspace }) => {
		const resource = { kind, id }
		const local = validateSemanticData(kind, data)
		if (local.length > 0) throw new SemanticValidationError(`The ${kind} is not valid: ${summary(local)}.`, local, resource)
		// Rule 的 `constrains` 不能指向自己：資源本身就看得出的錯，寫入時拒絕（11 §2〔推得：D336、D250〕）。
		const self = kind === 'rule' && Array.isArray(data.constrains) ? data.constrains.flatMap((target, index) => target === id ? [{ code: 'semantic.constrains_self', path: jsonPointer('/constrains', index), message: `constrains names ${id}, the Rule itself; a Rule constrains other Features or Rules (D336).` }] : []) : []
		if (self.length > 0) throw new SemanticValidationError(`The ${kind} is not valid: ${summary(self)}.`, self, resource)
		// 名稱空間（D324、D341）：這次新加的名稱和另一個沒有刪除的定義同名時拒絕。
		const names = await newNameCollisions(workspace, { kind, id, data, previous })
		if (names.length > 0) throw new SemanticValidationError(`The ${kind}'s name is already used: ${summary(names)}.`, names, resource)
		// Feature 的關鍵情境（D460）是顯示提示：目標的種類不對也只是 validate 的 warning，不在寫入時檢查（D472）。
		if (relationFields(kind, data).every(field => field.targets.length === 0)) return
		const others = new WorkspaceIndex(workspace, id)
		const resolve = async (target: string) => target === id ? kind : await others.kindOf(target)
		const kinds = await checkRelationKinds(kind, data, resolve, previous)
		if (kinds.length > 0) throw new SemanticValidationError(`The ${kind} has a relation to a target of the wrong kind: ${summary(kinds)}.`, kinds, resource)
	}
}

/**
 * 復原時的檢查：定義名稱的種類（名詞、持有公式和 Predicate 的 Rule）復原時不能和沒有刪除的定義撞名（D341）。Feature 復原時，它底下
 * 跟著回來的 Rule 的名稱也一樣（W-03d 驗收第 3 點）。
 */
function restoreValidatorFor(kind: SemanticResourceKind): ResourceValidator | undefined {
	if (kind === 'feature') {
		return async ({ id, workspace }) => {
			const names = await restoredFeatureNameCollisions(workspace, id)
			if (names.length > 0) throw new SemanticValidationError(`The feature cannot be restored: ${summary(names)}.`, names, { kind, id })
		}
	}
	if (!NAME_SOURCE_KINDS.includes(kind)) return undefined
	return async ({ id, data, workspace }) => {
		const names = await restoredNameCollisions(workspace, { kind, id, data })
		if (names.length > 0) throw new SemanticValidationError(`The ${kind} cannot be restored: ${summary(names)}.`, names, { kind, id })
	}
}

function summary(diagnostics: readonly Readonly<{ code: string; path: string }>[]): string {
	return diagnostics.slice(0, 3).map(item => `${item.code} at ${item.path || '/'}`).join('; ') + (diagnostics.length > 3 ? `; and ${diagnostics.length - 3} more` : '')
}

/**
 * 同一個 Workspace 裡、正在寫的這個檔案以外的資源（包括已軟刪除的）：只看每個集合的檔名（一次寫入每個集合最多列一次，批次寫入的整批
 * 共用一份讀取，`file-native.ts` 的 `cachedLookupUnlocked`）。這裡不用衍生索引（P1-04，`src/platform/derived-index/`）：寫入時看的是
 * 「整批寫入之後」的狀態（同一批還沒寫進磁碟的內容），衍生索引從一個已經寫好的 Workspace 建出來，不是增量的。讀不懂的檔案（繞過服務的
 * 修改）不擋這次寫入：集合裡有那個檔名就算那個種類，由 validate 標出（D110）。
 */
class WorkspaceIndex {
	private readonly resources = new Map<string, ReadonlySet<string>>()

	constructor(private readonly workspace: ResourceLookup, private readonly ownId: string) {}

	/** 這個 ID 在其他地方是哪一種資源；正在寫的這個檔案本身不算。 */
	async kindOf(target: string): Promise<string | undefined> {
		if (target === this.ownId) return undefined
		for (const candidate of this.workspace.kinds) {
			let ids = this.resources.get(candidate)
			if (!ids) this.resources.set(candidate, ids = new Set(await this.workspace.ids(candidate)))
			if (ids.has(target)) return candidate
		}
		// Asset 不是登記的集合（20 §8 固定的版面），另外問：指向 Asset 的關係也要判斷得出種類不對（11 §2，P1-09 review）。
		return await this.workspace.isAsset(target) ? ASSET_RESOURCE_KIND : undefined
	}
}

export const SEMANTIC_COLLECTIONS: readonly ResourceCollectionDefinition[] = Object.freeze(
	(Object.keys(SEMANTIC_DIRECTORIES) as SemanticResourceKind[]).map((kind) => {
		const validateRestore = restoreValidatorFor(kind)
		return Object.freeze({ kind, directory: SEMANTIC_DIRECTORIES[kind], validate: validatorFor(kind), ...(validateRestore ? { validateRestore } : {}) })
	}),
)

/** Lifecycle 的集合（P1-17，20 §2：`semantic/lifecycles/<id>.json`），分類也是 `semantic`（D243）。 */
export const LIFECYCLE_DIRECTORY = 'semantic/lifecycles'

/**
 * Lifecycle 的內容檢查（11 §2、§7.2、§7.4，F-04b）：先檢查元素格式本身（`lifecycle-elements.ts` 的同一個資源的檢查：欄位、`key`、元素 ID、
 * 說明和旗標只在根的公開事件、`necessary` 必填、內部引用、D349），通過之後用 ID 衍生的名稱編譯、跑帶預算的 `define()`（D337），error 拒絕
 * 寫入；超過預算不拒絕（11 §7.2）。不讀其他資源：引用 Lifecycle 的錨點、決策表條件
 * 照 D110 在讀取和 validate 時處理。`limits` 只給測試換上限。
 *
 * 例外是 `derivedFrom`（P1-09，11 §7.3〔推得：D250〕）：和語意節點的關係一樣，這次新加的目標存在但不是主題時拒絕（11 §2、
 * D250），原本就有的目標不再檢查；目標不存在、已軟刪除照 D110 只產生診斷。
 */
export function lifecycleValidator(limits?: LifecycleLimits): ResourceValidator {
	return async ({ id, data, previous, workspace }) => {
		const resource = { kind: LIFECYCLE_RESOURCE_KIND, id } as const
		const local = validateLifecycleElements(data)
		if (local.length > 0) throw new SemanticValidationError(`The lifecycle is not valid: ${summary(local)}.`, local, resource)
		const refusals = lifecycleModelRefusals(data, limits)
		if (refusals.length > 0) throw new SemanticValidationError(`The Lifecycle model is invalid: ${summary(refusals)}.`, refusals, resource)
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

/** 章的清單（`chapters.ts`，D460）：儲存引擎登記的文件資源（`file-native.ts` 的 `documents`）。 */
export const CHAPTERS_DOCUMENT: ResourceDocumentDefinition = Object.freeze({
	kind: CHAPTERS_RESOURCE_KIND,
	path: CHAPTERS_PATH,
	validate: (data: JsonObject) => {
		const issues = validateChaptersData(data)
		if (issues.length > 0) throw new SemanticValidationError('The chapter list is not valid.', issues)
	},
})
