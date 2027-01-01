import type { JsonObject } from '../../domain/validation'
import type { ResourceCollectionDefinition, ResourceDocumentDefinition, ResourceValidator } from '../../persistence/file-native'
import { CHAPTERS_PATH, CHAPTERS_RESOURCE_KIND, validateChaptersData } from './chapters'
import { CLAIMS_OPEN } from './claims-open'
import { lifecycleModelRefusals, type LifecycleLimits } from './lifecycle-check'
import { validateLifecycleElements } from './lifecycle-elements'
import { NAME_SOURCE_KINDS, newNameCollisions, restoredFeatureNameCollisions, restoredNameCollisions } from './names'
import { LIFECYCLE_RESOURCE_KIND, SemanticValidationError, validateSemanticData, type SemanticResourceKind } from './schema'

/**
 * 語意節點在儲存引擎裡的集合（20 §2：`semantic/stories`、`features`、`rules`、`scenarios`，每個節點一個檔案、檔名是內部 ID；D321
 * 之後 Rule 是自己的集合，D336 之後沒有 `contracts`）。分類是 `semantic`（`src/platform/change-sets/categories.ts`）。
 *
 * 每個集合登記內容檢查（`validate`），所以經過儲存引擎的每一次建立和改寫，包括批次寫入（P1-03，`batch.ts`），都在獨占鎖裡照
 * 11 §2、D250 的寫入錯誤拒絕。2026-12-18 D472 之後只拒絕 A 級的無法存放（21 §4「問題的分級」）：內容本身的 A 級檢查
 * （`validateSemanticData` 的 `scope: 'storage'`）和名稱空間新加的重複。關係目標的種類不對、Rule 的 `parent` 不存在這類要看其他資源的問題是 B 級，
 * 照 D110 在 validate 報 error（11 §2〔推得：D110、D321〕）。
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
	// 操作（D463）：一個操作一個檔案，比照名詞（20 §2〔推得：D243、D321、D463〕；資料夾名稱照 20 §2 由實作定）。
	operation: 'semantic/operations',
})

function validatorFor(kind: SemanticResourceKind, claims: boolean): ResourceValidator {
	return async ({ id, data, previous, workspace }) => {
		const resource = { kind, id }
		// 只拒絕 A 級（無法存放，21 §4「問題的分級」，D472）：B 級的資料不一致（型別、`constrains` 指向自己或自己的 Feature、例子列缺值等）照樣寫入，
		// 寫入的回應和 validate 報 error。
		const local = validateSemanticData(kind, data, { id, scope: 'storage', claims })
		if (local.length > 0) throw new SemanticValidationError(`The ${kind} is not valid: ${summary(local)}.`, local, resource)
		// 名稱空間（D324、D341）：這次新加的名稱和另一個沒有刪除的定義同名時拒絕（會讓名稱解析不唯一，A 級，D472）。
		const names = await newNameCollisions(workspace, { kind, id, data, previous })
		if (names.length > 0) throw new SemanticValidationError(`The ${kind}'s name is already used: ${summary(names)}.`, names, resource)
		// 關係的目標種類不對（包括新加的）是 B 級，不在寫入時檢查，validate 報 `validation.target_kind`（11 §2、21 §4，2026-12-18 D472 修訂）。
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
 * 語意節點的集合。`claims` 是主張（`expression.claims`）開放了沒有：檢查主張的部分做好之前，產品一律不開（{@link SEMANTIC_COLLECTIONS}），只有測試傳 `true`
 * （17 §9.1〔共識：D563〕）。
 */
export function semanticCollections({ claims = CLAIMS_OPEN }: Readonly<{ claims?: boolean }> = {}): readonly ResourceCollectionDefinition[] {
	return Object.freeze((Object.keys(SEMANTIC_DIRECTORIES) as SemanticResourceKind[]).map((kind) => {
		const validateRestore = restoreValidatorFor(kind)
		return Object.freeze({ kind, directory: SEMANTIC_DIRECTORIES[kind], validate: validatorFor(kind, claims), ...(validateRestore ? { validateRestore } : {}) })
	}))
}

export const SEMANTIC_COLLECTIONS: readonly ResourceCollectionDefinition[] = semanticCollections()

/** Lifecycle 的集合（P1-17，20 §2：`semantic/lifecycles/<id>.json`），分類也是 `semantic`（D243）。 */
export const LIFECYCLE_DIRECTORY = 'semantic/lifecycles'

/**
 * Lifecycle 的內容檢查（11 §2、§7.2、§7.4，F-04b）：先檢查元素格式本身（`lifecycle-elements.ts` 的同一個資源的檢查：欄位、`key`、元素 ID、
 * 說明和旗標只在根的公開事件、`necessary` 必填、內部引用、D349），通過之後用 ID 衍生的名稱編譯、跑帶預算的 `define()`（D337），error 拒絕
 * 寫入；超過預算不拒絕（11 §7.2）。不讀其他資源：引用 Lifecycle 的錨點、決策表條件
 * 照 D110 在讀取和 validate 時處理。`limits` 只給測試換上限。
 *
 * `derivedFrom`（P1-09，11 §7.3）的目標種類不對和語意節點的關係一樣是 B 級，不在寫入時檢查，validate 報 `validation.target_kind`
 * （2026-12-18 D472 修訂；原本這次新加的目標種類不對時拒絕）。
 */
export function lifecycleValidator(limits?: LifecycleLimits): ResourceValidator {
	return async ({ id, data }) => {
		const resource = { kind: LIFECYCLE_RESOURCE_KIND, id } as const
		const local = validateLifecycleElements(data)
		if (local.length > 0) throw new SemanticValidationError(`The lifecycle is not valid: ${summary(local)}.`, local, resource)
		const refusals = lifecycleModelRefusals(data, limits)
		if (refusals.length > 0) throw new SemanticValidationError(`The Lifecycle model is invalid: ${summary(refusals)}.`, refusals, resource)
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
