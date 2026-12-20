import type { Diagnostic } from '../../domain/validation'
import { ChangeSetError } from '../../platform/change-sets/store'
import type { DerivedIndex, ValidationDiagnostic, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { SnapshotReadError } from '../../platform/derived-index/snapshot'
import type { MergeValidation } from '../../platform/derived-index/merge-check'
import { blocksMerge, diagnosticMatchKeyIn, markPreExisting, summarizeValidation, validationOf, type ValidationSummary } from '../../platform/derived-index/validate'
import { waiverEvaluator } from '../../platform/handoff/waivers'
import type { ImpactPolicy } from '../../platform/impact/semantic-diff'
import type { DecisionBinding } from '../../platform/reviews/decision-binding'
import type { ProjectActor } from '../../platform/projects/service'
import { validateLifecycleElements, type LifecycleElements } from '../../platform/semantic/lifecycle-elements'
import { lifecycleKeyViewPath } from '../../platform/semantic/lifecycle-key-view'
import { nodeTitles } from '../../platform/semantic/node-extras'
import { LIFECYCLE_RESOURCE_KIND } from '../../platform/semantic/schema'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ChangeSetService } from './change-sets'

/**
 * 衍生索引的驗證接到合併前限制和讀取的地方（P1-04）。
 *
 * - **合併前限制**（22 §3「merge 之後的結果通過全部驗證」；變更集的 merge 和合併變更集在 `merge.ts`，分支合併在
 *   `branch-merges.ts`）：{@link workspaceValidationDiagnostics} 把 `error` 等級的診斷變成合併前限制的一項（`merge.invalid_result`
 *   或 `branch_merge.invalid_result`，後面接每一筆診斷，Workbench 的清單照診斷碼顯示）；`warning` 不擋，merge 成功時放在回應裡；
 *   `advisory` 不回傳（P1-16 的 `readiness.advisory` 從讀取的地方拿），例外是這個 merge 新造成、沒有被豁免的已知矛盾：另外變成一項
 *   （`merge.new_contradiction` 或 `branch_merge.new_contradiction`，21 §4、22 §3，D472）。Git 讀不到 merge 的結果時 fail closed。
 * - **讀取**（24 §1 的 `validate`；MCP 的 `validate_change_set`、Workbench 的 HTTP）：{@link WorkspaceValidationService.validate} 在
 *   變更集的 worktree 上建索引、驗證，回傳全部的診斷和每個等級的數量。這裡沒有和目標分支比對內嵌節點 ID（那是 merge 前的檢查，
 *   merge 時一定會做）。之後的交接和 `readiness`（P1-16）從這裡取。
 * - **讀的人看得懂**（{@link annotateDiagnostics}，24 §1 的工具輸出是實作細節；判讀記在 handoff §1.2.20）：每一筆診斷另外帶所在的資源
 *   （`resource`：種類、ID、標題），Lifecycle 檔案裡的診斷另外帶 key 檢視的位置（`keyPath`；`path` 照 D353 維持元素格式）；和變更集的
 *   base（目標分支同步到的 commit）上同樣的檢查比，同一個等級、診斷碼、檔案、位置、節點和目標的診斷在 base 上就有時標 `preExisting`
 *   （不比訊息：Lifecycle 的反例等文字可能因為不相關的修改而不同）。base 讀不到時（Git 資料遺失）不標，`base` 是 null。
 */

export type MergeValidationOutcome = Readonly<{ blocking: readonly Diagnostic[]; warnings: readonly ValidationDiagnostic[] }>

/** merge 的回應最多列出幾筆 error、幾筆 warning；其餘合成一筆 `validation.more_diagnostics`（帶總數），完整的清單用 `validate` 讀。 */
export const MERGE_DIAGNOSTIC_LIST_LIMIT = 100

function limited(list: readonly ValidationDiagnostic[], level: 'error' | 'warning' | 'advisory'): readonly ValidationDiagnostic[] {
	if (list.length <= MERGE_DIAGNOSTIC_LIST_LIMIT) return list
	const what = level === 'error' ? 'errors' : level === 'warning' ? 'warnings' : 'new known contradictions'
	return [...list.slice(0, MERGE_DIAGNOSTIC_LIST_LIMIT), { level, code: 'validation.more_diagnostics', path: '/', message: `${list.length - MERGE_DIAGNOSTIC_LIST_LIMIT} more ${what} are not listed (${list.length} in all); read them with validate.` }]
}

/**
 * 合併前限制「沒有這個 merge 新造成的已知矛盾」（22 §3，21 §4「問題的分級」C 級〔共識：D472〕）：`code` 是限制的診斷碼（`merge.new_contradiction` 或
 * `branch_merge.new_contradiction`），`waived` 回傳有效的豁免涵蓋的那幾筆（11 §7.4：Decision 綁定的 digest 都和現在相同、涵蓋那個矛盾）。
 */
export type NewContradictionCheck = Readonly<{ code: string; waived?: (merge: MergeValidation) => Promise<ReadonlySet<ValidationDiagnostic>> }>

function shownOf(list: readonly ValidationDiagnostic[]): string {
	return list.slice(0, 3).map(item => `${item.code} ${item.file ?? ''}${item.path === '/' ? '' : item.path}`.trim()).join('; ') + (list.length > 3 ? '; …' : '')
}

/**
 * merge 的結果的驗證變成合併前限制（見檔頭）。`read` 回傳 {@link MergeValidation} 而且給了 `contradictions` 時，另外擋這個 merge 新造成、沒有被豁免的
 * 已知矛盾（後面接每一筆診斷，等級照舊是 `advisory`）；只回傳診斷時只看 `error`。
 */
export async function workspaceValidationDiagnostics(input: Readonly<{ code: string; config: WorkspaceIndexConfig; read: (config: WorkspaceIndexConfig) => Promise<readonly ValidationDiagnostic[] | MergeValidation>; contradictions?: NewContradictionCheck }>): Promise<MergeValidationOutcome> {
	let read: readonly ValidationDiagnostic[] | MergeValidation
	try { read = await input.read(input.config) }
	catch (error) {
		if (!(error instanceof SnapshotReadError)) throw error
		return { blocking: [{ code: input.code, path: '/', message: `The result of the merge could not be read from Git to validate it (${error.message}).` }], warnings: [] }
	}
	const merge = isMergeValidation(read) ? read : undefined
	const diagnostics = merge ? merge.diagnostics : read as readonly ValidationDiagnostic[]
	const errors = blocksMerge(diagnostics)
	const warnings = limited(diagnostics.filter(item => item.level === 'warning'), 'warning')
	const blocking: Diagnostic[] = []
	if (errors.length > 0)
		blocking.push({ code: input.code, path: '/', message: `The result of the merge does not pass validation: ${errors.length} problem(s) (${shownOf(errors)}); fix them in a change set first (22 §3, D110).` }, ...limited(errors, 'error'))
	if (merge && input.contradictions && merge.contradictions.length > 0) {
		const waived = input.contradictions.waived ? await input.contradictions.waived(merge) : new Set<ValidationDiagnostic>()
		const open = merge.contradictions.filter(item => !waived.has(item))
		if (open.length > 0)
			blocking.push({ code: input.contradictions.code, path: '/', message: `The merge brings ${open.length} known contradiction(s) that the target branch does not have (${shownOf(open)}); fix them, or have someone who may finalize waive each one by resolving a review thread on its node with a waive Decision (21 §4, 11 §7.4, D472).` }, ...limited(open, 'advisory'))
	}
	return { blocking, warnings }
}

function isMergeValidation(value: readonly ValidationDiagnostic[] | MergeValidation): value is MergeValidation {
	return !Array.isArray(value)
}

/** 新已知矛盾所在的節點（查豁免的留言串用），依字碼排序。 */
export function contradictionNodes(merge: MergeValidation): readonly string[] {
	return [...new Set(merge.contradictions.flatMap(item => item.node === undefined ? [] : [item.node]))].sort()
}

/**
 * 有效的豁免涵蓋的新已知矛盾（11 §7.4〔共識：D265、D329〕）：`decisions` 是錨定在那些矛盾的節點上、算進這次 merge 的留言串記錄的 Decision 綁定，在 merge 的結果上
 * 判斷效力（`waivers.ts` 的 `covers`：綁定的 digest 都和現在相同、涵蓋那個矛盾）。
 */
export function waivedContradictions(merge: MergeValidation, decisions: readonly DecisionBinding[], policy: ImpactPolicy): ReadonlySet<ValidationDiagnostic> {
	const waives = decisions.filter(binding => binding.kind === 'waive')
	if (waives.length === 0) return new Set()
	const evaluator = waiverEvaluator(merge.result, policy)
	return new Set(merge.contradictions.filter(item => item.node !== undefined && waives.some(binding => evaluator.covers(binding, { code: item.code, node: item.node!, path: item.path }))))
}

/** 讀取時一筆診斷多帶的說明（見檔頭）。 */
export type ValidationDiagnosticView = ValidationDiagnostic & Readonly<{
	/** 診斷所在的資源：種類、ID 和標題（Rule 是 statement 的顯示字串；找不到標題時是空字串）。`file` 不是任何資源的檔案時沒有。 */
	resource?: Readonly<{ kind: string; id: string; title: string }>
	/** Lifecycle 檔案裡的診斷：`path` 換成 key 檢視的名稱位置（D353 的 MCP 寫法）；和 `path` 相同時沒有。 */
	keyPath?: string
	/** 變更集的 base 上就有同樣的診斷（不是這個變更集造成的）。 */
	preExisting?: true
}>

export type WorkspaceValidationReport = Readonly<{
	diagnostics: readonly ValidationDiagnosticView[]
	summary: ValidationSummary
	/** 有 `error` 等級的診斷：merge 會被擋（merge 時另外和目標分支比對內嵌節點 ID）。 */
	mergeBlocked: boolean
	/** 比對 `preExisting` 的 base commit；讀不到時是 null。 */
	base: string | null
	/** `diagnostics` 裡標了 `preExisting` 的，每個等級幾筆；沒有 base 時是 null。 */
	preExisting: ValidationSummary | null
}>

/**
 * 替診斷補上所在的資源、Lifecycle 的 key 檢視位置，給了 `base` 的診斷時標出 base 上就有的（見檔頭）。同樣的診斷在 base 上有幾筆，就最多標
 * 幾筆。
 */
export async function annotateDiagnostics(index: DerivedIndex, diagnostics: readonly ValidationDiagnostic[], base?: Readonly<{ index: DerivedIndex; diagnostics: readonly ValidationDiagnostic[] }>): Promise<readonly ValidationDiagnosticView[]> {
	const byFile = new Map<string, Readonly<{ kind: string; id: string }>>()
	for (const resource of index.resources) if (!byFile.has(resource.file)) byFile.set(resource.file, { kind: resource.kind, id: resource.id })
	for (const asset of index.assets.values()) if (!byFile.has(asset.file)) byFile.set(asset.file, { kind: 'asset', id: asset.id })
	const located = [...new Set(diagnostics.flatMap(item => item.file === undefined ? [] : [item.file]))].flatMap(file => byFile.has(file) ? [byFile.get(file)!] : [])
	const title = await nodeTitles(index, located)
	const keyPaths = new Map<string, ((path: string) => string) | null>()
	const keyPathOf = (file: string): ((path: string) => string) | null => {
		if (keyPaths.has(file)) return keyPaths.get(file)!
		const resource = index.resources.find(item => item.file === file && item.kind === LIFECYCLE_RESOURCE_KIND)
		let convert: ((path: string) => string) | null = null
		if (resource) {
			const doc: Record<string, unknown> = { ...resource.data }
			delete doc.id
			delete doc.deleted
			if (validateLifecycleElements(doc).length === 0) convert = lifecycleKeyViewPath(doc as unknown as LifecycleElements)
		}
		keyPaths.set(file, convert)
		return convert
	}
	// 比對規則和交接的 `readiness` 共用（`markPreExisting`，D459；例子表的列用列 ID 比，D483 (2)）。
	const preExisting = base ? markPreExisting(diagnostics, base.diagnostics, diagnosticMatchKeyIn(index), diagnosticMatchKeyIn(base.index)) : []
	return diagnostics.map((item, position) => {
		const at = item.file === undefined ? undefined : byFile.get(item.file)
		const convert = at?.kind === LIFECYCLE_RESOURCE_KIND ? keyPathOf(item.file!) : null
		const keyPath = convert ? convert(item.path) : undefined
		return {
			...item,
			...(at ? { resource: { ...at, title: title(at) } } : {}),
			...(keyPath !== undefined && keyPath !== item.path ? { keyPath } : {}),
			...(preExisting[position] ? { preExisting: true as const } : {}),
		}
	})
}

export type WorkspaceValidationService = Readonly<{
	validate(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<WorkspaceValidationReport>
}>

export function createWorkspaceValidationService(options: Readonly<{ changeSets: () => ChangeSetService; config?: WorkspaceIndexConfig }>): WorkspaceValidationService {
	return Object.freeze({
		async validate(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<WorkspaceValidationReport> {
			const config = options.config ?? PRODUCT_WORKSPACE_INDEX
			const index = await options.changeSets().read(idOrSlug, changeSetId, actor, reader => reader.derivedIndex(config))
			// 驗證結果依衍生索引快取（22 §3「結果由衍生索引快取」；`validationOf`）：和 merge、交接、豁免讀同一份索引時共用。
			const diagnostics = await validationOf(index)
			const summary = summarizeValidation(diagnostics)
			// base 上的同一組檢查（見檔頭）：Git 資料遺失時不標，照樣回傳 worktree 的結果。
			let base: Readonly<{ commit: string; index: DerivedIndex; diagnostics: readonly ValidationDiagnostic[] }> | null = null
			try {
				const comparison = await options.changeSets().compareIndexes(idOrSlug, changeSetId, actor, config)
				base = { commit: comparison.base.commit, index: comparison.base.index, diagnostics: await validationOf(comparison.base.index) }
			}
			catch (error) {
				if (!(error instanceof ChangeSetError && error.code === 'change_set.unavailable')) throw error
			}
			const annotated = await annotateDiagnostics(index, diagnostics, base ?? undefined)
			return {
				diagnostics: annotated,
				summary,
				mergeBlocked: summary.errors > 0,
				base: base?.commit ?? null,
				preExisting: base ? summarizeValidation(annotated.filter(item => item.preExisting)) : null,
			}
		},
	})
}
